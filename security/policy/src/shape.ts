/** Minimal closed-schema checks. Unknown properties always fail. */
export type Check = (value: unknown, at: string) => string | null;

export const str =
  (pattern?: RegExp, max = 512): Check =>
  (v, at) => {
    if (typeof v !== "string") return `${at}: expected string`;
    if (v.length > max) return `${at}: longer than ${max}`;
    return pattern && !pattern.test(v) ? `${at}: bad format` : null;
  };

export const int =
  (min = 0, max = Number.MAX_SAFE_INTEGER): Check =>
  (v, at) =>
    Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max
      ? null
      : `${at}: expected integer ${min}..${max}`;

export const bool: Check = (v, at) => (typeof v === "boolean" ? null : `${at}: expected boolean`);

export const oneOf =
  (...allowed: readonly (string | number)[]): Check =>
  (v, at) =>
    allowed.includes(v as string) ? null : `${at}: not an allowed value`;

export const nullable =
  (check: Check): Check =>
  (v, at) =>
    v === null ? null : check(v, at);

export const list =
  (check: Check, max = 1000): Check =>
  (v, at) => {
    if (!Array.isArray(v)) return `${at}: expected array`;
    if (v.length > max) return `${at}: more than ${max} items`;
    for (let i = 0; i < v.length; i++) {
      const problem = check(v[i], `${at}[${i}]`);
      if (problem) return problem;
    }
    return null;
  };

/** Keys ending in "?" are optional. Values of unknown keys are never echoed. */
export const closed = (shape: Record<string, Check>): Check => {
  const checks = new Map<string, { check: Check; optional: boolean }>();
  for (const [key, check] of Object.entries(shape)) {
    const optional = key.endsWith("?");
    checks.set(optional ? key.slice(0, -1) : key, { check, optional });
  }
  return (v, at) => {
    if (typeof v !== "object" || v === null || Array.isArray(v)) return `${at}: expected object`;
    for (const key of Object.keys(v)) {
      if (!checks.has(key)) return `${at}: unknown property`;
    }
    for (const [key, { check, optional }] of checks) {
      if (!Object.hasOwn(v, key)) {
        if (optional) continue;
        return `${at}.${key}: missing`;
      }
      const problem = check((v as Record<string, unknown>)[key], `${at}.${key}`);
      if (problem) return problem;
    }
    return null;
  };
};

export const SHA256 = /^sha256:[0-9a-f]{64}$/;
export const GIT_SHA = /^[0-9a-f]{40}$/;
