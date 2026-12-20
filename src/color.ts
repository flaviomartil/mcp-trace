/**
 * Colour handling following https://no-color.org/ :
 * colour is disabled when the NO_COLOR environment variable is present
 * (regardless of its value, even an empty string), when --no-color is
 * passed, or when the destination stream is not a TTY.
 */

export interface ColorOptions {
  /** Explicitly disable colour (the --no-color flag). */
  noColor?: boolean;
  /** Explicitly enable or disable colour. */
  color?: boolean;
  /** Alias for `color`. */
  useColor?: boolean;
  /** Force colour output even when the stream is not a TTY. */
  forceColor?: boolean;
  /** Environment to consult for NO_COLOR; defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Whether the destination stream is a TTY; defaults to process.stdout.isTTY. */
  isTTY?: boolean;
}

export type ColorPreference = boolean | ColorOptions;

/** Presence of NO_COLOR, even with an empty value, disables colour. */
export function hasNoColorEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return Object.prototype.hasOwnProperty.call(env, "NO_COLOR") && env.NO_COLOR !== undefined;
}

export function shouldUseColor(options: ColorOptions = {}): boolean {
  if (options.noColor) return false;
  if (hasNoColorEnv(options.env ?? process.env)) return false;
  const explicit = options.color ?? options.useColor;
  if (explicit !== undefined) return explicit;
  if (options.forceColor) return true;
  return Boolean(options.isTTY ?? process.stdout.isTTY);
}

/** Alias for {@link shouldUseColor}. */
export function resolveUseColor(options: ColorOptions = {}): boolean {
  return shouldUseColor(options);
}

/**
 * Resolve a formatter colour argument. A boolean is taken as an already
 * resolved decision; an options object is resolved against NO_COLOR and
 * the given TTY default; `undefined` resolves against the environment
 * and the TTY default.
 */
export function resolveColorPreference(
  preference: ColorPreference | undefined,
  isTTYDefault?: boolean,
): boolean {
  if (typeof preference === "boolean") return preference;
  if (preference === undefined) return shouldUseColor({ isTTY: isTTYDefault });
  return shouldUseColor({
    noColor: preference.noColor,
    color: preference.color,
    useColor: preference.useColor,
    forceColor: preference.forceColor,
    env: preference.env,
    isTTY: preference.isTTY ?? isTTYDefault,
  });
}

const RESET = "\u001b[0m";

function apply(code: number, text: string, enabled: boolean): string {
  return enabled ? `\u001b[${code}m${text}${RESET}` : text;
}

export function bold(text: string, enabled = true): string {
  return apply(1, text, enabled);
}

export function dim(text: string, enabled = true): string {
  return apply(2, text, enabled);
}

export function red(text: string, enabled = true): string {
  return apply(31, text, enabled);
}

export function green(text: string, enabled = true): string {
  return apply(32, text, enabled);
}

export function yellow(text: string, enabled = true): string {
  return apply(33, text, enabled);
}

export function cyan(text: string, enabled = true): string {
  return apply(36, text, enabled);
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[[0-9;]*m/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}
