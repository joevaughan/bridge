// One line per state change, to stderr. Callers pass fixed messages and
// metadata only: never the token, terminal bytes or transcript text.

export type LogSink = (line: string) => void;

let sink: LogSink = (line) => process.stderr.write(line + "\n");

export function setLogSink(next: LogSink): LogSink {
  const prev = sink;
  sink = next;
  return prev;
}

export function log(msg: string): void {
  sink(`${new Date().toISOString()} bridge-agent: ${msg}`);
}
