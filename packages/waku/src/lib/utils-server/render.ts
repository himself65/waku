import type { RenderHtml, RenderHtmlFallback, RenderRsc } from '../types.js';
import { ETAGS_ID } from '../utils-isomorphic/etags.js';
import {
  RENDER_CANCELLATION,
  getDigestIfRenderCancellation,
} from '../utils-isomorphic/render-cancellation.js';
import { renderWithWeakPromises } from './weak-promise-stream.js';

const HTML_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'private, no-store',
};

const validateRscElementIds = (elements: Record<string, unknown>) => {
  for (const id of Object.keys(elements)) {
    if (id.startsWith('_')) {
      throw new Error(`RSC element IDs starting with "_" are reserved for Waku internals: ${id}`);
    }
  }
};

const abortOnCancel = (
  stream: ReadableStream<Uint8Array>,
  abortController: AbortController,
): ReadableStream<Uint8Array> => {
  const reader = stream.getReader();
  return new ReadableStream(
    {
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
        } else {
          controller.enqueue(value);
        }
      },
      cancel() {
        abortController.abort(RENDER_CANCELLATION);
        return reader.cancel(RENDER_CANCELLATION);
      },
    },
    { highWaterMark: 0 },
  );
};

export function createRenderUtils({
  temporaryReferences,
  renderToReadableStream,
  loadSsrEntryModule,
  buildId,
  createDebugChannel,
  debugId,
  onError: reportError,
}: {
  temporaryReferences: unknown;
  renderToReadableStream: (
    data: unknown,
    options?: object,
    extraOptions?: object,
  ) => ReadableStream;
  loadSsrEntryModule: () => Promise<typeof import('../vite-entries/entry.ssr.js')>;
  buildId: string;
  createDebugChannel?:
    | (() => {
        readable: ReadableStream<Uint8Array>;
        writable: WritableStream<Uint8Array>;
      })
    | undefined;
  debugId?: string | undefined;
  onError: (e: unknown) => void;
}): {
  renderRsc: RenderRsc;
  renderHtml: RenderHtml;
  renderHtmlFallback: RenderHtmlFallback;
} {
  const onError = (error: unknown): string | undefined => {
    const digest = getDigestIfRenderCancellation(error);
    if (digest) {
      return digest;
    }
    reportError(error);
  };

  const abortControllerByRscStream = new WeakMap<ReadableStream, AbortController>();

  return {
    async renderRsc(elements, options) {
      validateRscElementIds(elements);
      const data: Record<string, unknown> = buildId
        ? { ...elements, _buildId: buildId }
        : { ...elements };
      if (options && 'value' in options) {
        data._value = options.value;
      }
      if (options?.etags && Object.keys(options.etags).length) {
        data[ETAGS_ID] = options.etags;
      }
      const abortController = new AbortController();
      const rscStream = renderWithWeakPromises(data, (model) =>
        renderToReadableStream(
          model,
          {
            temporaryReferences,
            signal: abortController.signal,
            onError,
            debugChannel: createDebugChannel?.(),
          },
          {
            onClientReference(metadata: {
              id: string;
              name: string;
              deps: { js: string[]; css: string[] };
            }) {
              options?.unstable_clientModuleCallback?.(metadata.deps.js);
            },
          },
        ),
      );
      abortControllerByRscStream.set(rscStream, abortController);
      return rscStream;
    },
    async renderHtml(elementsStream, html, options) {
      const { INTERNAL_renderHtmlStream: renderHtmlStream } = await loadSsrEntryModule();

      // Cancelling the document does not reach the RSC streams it is rendered from.
      const abortController =
        abortControllerByRscStream.get(elementsStream) ?? new AbortController();
      const rscHtmlStream = renderToReadableStream(html, {
        signal: abortController.signal,
        onError,
      });
      const htmlResult = await renderHtmlStream(elementsStream, rscHtmlStream, {
        formState: options?.formState as never,
        nonce: options?.nonce,
        extraScriptContent: options?.unstable_extraScriptContent,
        debugId,
        onError,
      });
      return new Response(abortOnCancel(htmlResult.stream, abortController), {
        status: htmlResult.status || options?.status || 200,
        headers: HTML_HEADERS,
      });
    },
    async renderHtmlFallback(options) {
      const { INTERNAL_renderHtmlFallback: renderHtmlFallback } = await loadSsrEntryModule();
      const html = await renderHtmlFallback({
        nonce: options?.nonce,
        extraScriptContent: options?.unstable_extraScriptContent,
      });
      return new Response(html, { headers: HTML_HEADERS });
    },
  };
}
