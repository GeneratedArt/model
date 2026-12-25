/** One way in which the thing under test broke its contract. It names a rule and a place. */
export interface Finding {
  readonly rule: string;
  readonly at: string;
}

export const finding = (rule: string, at: string): Finding => ({ rule, at });

/** Collects findings, so that one run shows every problem and not only the first. */
export class Findings {
  readonly found: Finding[] = [];

  expect(ok: boolean, rule: string, at: string): void {
    if (!ok) this.found.push(finding(rule, at));
  }
}
