export function hangingChild() {
  let settle!: (value: { code: number; signal: string | null }) => void;
  let closeOut!: () => void;
  let closeErr!: () => void;
  const status = new Promise<{ code: number; signal: string | null }>((resolve) => {
    settle = resolve;
  });
  const hangingStream = (capture: (close: () => void) => void) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        capture(() => controller.close());
      },
    });
  return {
    pid: 1,
    stdout: hangingStream((close) => {
      closeOut = close;
    }),
    stderr: hangingStream((close) => {
      closeErr = close;
    }),
    status,
    kill(signal: string) {
      closeOut();
      closeErr();
      settle({ code: 0, signal });
    },
  };
}
