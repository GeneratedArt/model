import { ruleSet } from "../engine/index.ts";
import { ACCOUNT_RULES } from "./account.ts";
import type { SecurityProfile } from "./profile.ts";
import { ZONE_RULES } from "./zone.ts";

/** Every rule of this version of the package. */
export const RULES = ruleSet<SecurityProfile>([...ZONE_RULES, ...ACCOUNT_RULES]);
