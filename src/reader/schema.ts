/**
 * Strict JSON Schema validation and declassification classifier for the
 * quarantined reader (`extract`, BL-77 / docs/harness-2027.md §9.3).
 *
 * Declassification rule:
 * - `trusted`: booleans, finite numbers/integers, null, primitive enums/consts,
 *   strict ISO-8601 dates/date-times/times, and bounded identifiers matching a
 *   strict anchored pattern (no wildcards, whitespace, or URL characters).
 * - `untrusted` (free text): any other string. Callers must store free text in
 *   `ArtifactStore` as an `untrusted` artifact handle (`inlinePreview: null`)
 *   rather than returning it inline into the acting context.
 */

export type JsonSchemaPrimitiveType =
  | "object"
  | "array"
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "null";

export interface JsonSchema {
  readonly type?: JsonSchemaPrimitiveType | readonly JsonSchemaPrimitiveType[];
  readonly enum?: readonly (string | number | boolean | null)[];
  readonly const?: string | number | boolean | null;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | JsonSchema;
  readonly propertyNames?: JsonSchema;
  readonly items?: JsonSchema;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly exclusiveMinimum?: number;
  readonly exclusiveMaximum?: number;
  readonly multipleOf?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly format?: string;
  readonly pattern?: string;
  readonly anyOf?: readonly JsonSchema[];
  readonly oneOf?: readonly JsonSchema[];
  readonly description?: string;
  readonly title?: string;
}

export interface FreeTextLeaf {
  /** JSON Pointer-like path segments from the root value (empty for root string). */
  readonly path: readonly (string | number)[];
  readonly value: string;
}

export type SchemaValidationResult =
  | {
      readonly ok: true;
      readonly value: unknown;
      /** Free-text string leaves that must be quarantined as untrusted artifact handles. */
      readonly freeTextLeaves: readonly FreeTextLeaf[];
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

const ALLOWED_TYPES = new Set<JsonSchemaPrimitiveType>([
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
]);

const MAX_SCHEMA_DEPTH = 12;
const MAX_VALUE_DEPTH = 16;
const MAX_PATTERN_LENGTH = 256;
const MAX_STRICT_IDENTIFIER_LENGTH = 128;

/** Allowed characters for a declassifiable identifier value (no whitespace, slashes, or URL query chars). */
const STRICT_IDENTIFIER_VALUE_RE = /^[A-Za-z0-9._@+-]+$/;

/** Strict ISO-8601 date: YYYY-MM-DD. */
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Strict ISO-8601 date-time with timezone: YYYY-MM-DDTHH:MM:SS(.fff)?(Z|±HH:MM). */
const ISO_DATE_TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;

/** Strict ISO-8601 time: HH:MM:SS(.fff)?(Z|±HH:MM)?. */
const ISO_TIME_RE = /^(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:[Zz]|([+-])(\d{2}):(\d{2}))?$/;

/** Rejects simple nested quantifier patterns that can trigger catastrophic backtracking. */
const NESTED_QUANTIFIER_RE = /\([^)]*[+*?]\)[+*?{]/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPrimitive(value: unknown): value is string | number | boolean | null {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function isValidTimeComponents(hour: number, minute: number, second: number): boolean {
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59;
}

function isValidTzOffset(hour: number, minute: number): boolean {
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59;
}

export function isStrictIsoDate(value: string): boolean {
  const m = ISO_DATE_RE.exec(value);
  if (!m) return false;
  return isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]));
}

export function isStrictIsoDateTime(value: string): boolean {
  const m = ISO_DATE_TIME_RE.exec(value);
  if (!m) return false;
  if (!isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))) return false;
  if (!isValidTimeComponents(Number(m[4]), Number(m[5]), Number(m[6]))) return false;
  if (m[8] !== undefined && m[9] !== undefined) {
    if (!isValidTzOffset(Number(m[8]), Number(m[9]))) return false;
  }
  return true;
}

export function isStrictIsoTime(value: string): boolean {
  const m = ISO_TIME_RE.exec(value);
  if (!m) return false;
  if (!isValidTimeComponents(Number(m[1]), Number(m[2]), Number(m[3]))) return false;
  if (m[5] !== undefined && m[6] !== undefined) {
    if (!isValidTzOffset(Number(m[5]), Number(m[6]))) return false;
  }
  return true;
}

/**
 * Checks whether a JSON Schema `pattern` is strict enough to declassify matched
 * strings as trusted identifiers.
 *
 * Security invariants:
 * - Must be anchored with `^` and `$` and bounded in length.
 * - Must not contain unescaped wildcards (`.`), whitespace matchers (`\s`, `\S`,
 *   `\D`, `\W`, literal whitespace), negated character classes (`[^...]`), or
 *   URL/path separators (`/`, `?`, `&`, `=`).
 * - Must compile cleanly as a RegExp without nested quantifiers.
 */
export function isStrictIdentifierPattern(pattern: string): boolean {
  if (pattern.length < 3 || pattern.length > MAX_PATTERN_LENGTH) return false;
  if (!pattern.startsWith("^") || !pattern.endsWith("$")) return false;
  if (NESTED_QUANTIFIER_RE.test(pattern)) return false;

  let inCharClass = false;
  for (let i = 1; i < pattern.length - 1; i++) {
    const ch = pattern[i];
    if (ch === undefined) return false;
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (!next) return false;
      // Disallow whitespace, negated shorthands, and control escapes that allow prose/newlines.
      if (
        next === "s" ||
        next === "S" ||
        next === "D" ||
        next === "W" ||
        next === "n" ||
        next === "r" ||
        next === "t" ||
        next === "f" ||
        next === "v" ||
        next === "p" ||
        next === "P"
      ) {
        return false;
      }
      i++;
      continue;
    }

    if (inCharClass) {
      if (ch === "]") {
        inCharClass = false;
        continue;
      }
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") return false;
      if (ch === "/" || ch === "?" || ch === "&" || ch === "=") return false;
      continue;
    }

    if (ch === "[") {
      if (pattern[i + 1] === "^") return false; // Disallow negated character classes.
      inCharClass = true;
      continue;
    }

    // Outside character classes, reject unescaped wildcard `.`, whitespace, and URL characters.
    if (ch === ".") return false;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") return false;
    if (ch === "/" || ch === "?" || ch === "&" || ch === "=") return false;
  }

  if (inCharClass) return false;

  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks whether a JSON Schema can only match strictly declassifiable strings
 * (string const/enum, ISO-8601 date/date-time/time format, or a strict anchored
 * identifier pattern). Used to ensure dynamic object property names (`propertyNames`)
 * obey the same declassification rule as leaf values.
 */
export function isStrictlyDeclassifiableStringSchema(schema: JsonSchema): boolean {
  if (schema.anyOf) {
    return (
      schema.anyOf.length > 0 &&
      schema.anyOf.every((branch) => isStrictlyDeclassifiableStringSchema(branch))
    );
  }
  if (schema.oneOf) {
    return (
      schema.oneOf.length > 0 &&
      schema.oneOf.every((branch) => isStrictlyDeclassifiableStringSchema(branch))
    );
  }
  if (schema.const !== undefined) {
    return typeof schema.const === "string";
  }
  if (schema.enum !== undefined) {
    return schema.enum.length > 0 && schema.enum.every((entry) => typeof entry === "string");
  }
  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.includes("string")) return false;
  }
  if (schema.format === "date" || schema.format === "date-time" || schema.format === "time") {
    return true;
  }
  if (schema.pattern !== undefined && isStrictIdentifierPattern(schema.pattern)) {
    return true;
  }
  return false;
}

function validateSchemaNode(raw: unknown, path: string, depth: number): string | null {
  if (depth > MAX_SCHEMA_DEPTH) {
    return `schema at ${path} exceeds maximum depth (${MAX_SCHEMA_DEPTH})`;
  }
  if (!isPlainRecord(raw)) {
    return `schema at ${path} must be a JSON object`;
  }

  if (raw.type !== undefined) {
    if (typeof raw.type === "string") {
      if (!ALLOWED_TYPES.has(raw.type as JsonSchemaPrimitiveType)) {
        return `schema at ${path} has unsupported type "${raw.type}"`;
      }
    } else if (Array.isArray(raw.type)) {
      if (raw.type.length === 0) {
        return `schema at ${path} has empty type array`;
      }
      for (const t of raw.type) {
        if (typeof t !== "string" || !ALLOWED_TYPES.has(t as JsonSchemaPrimitiveType)) {
          return `schema at ${path} has unsupported type "${String(t)}"`;
        }
      }
    } else {
      return `schema at ${path}.type must be a string or array of strings`;
    }
  }

  if (raw.enum !== undefined) {
    if (!Array.isArray(raw.enum) || raw.enum.length === 0) {
      return `schema at ${path}.enum must be a non-empty array`;
    }
    for (const item of raw.enum) {
      if (!isPrimitive(item)) {
        return `schema at ${path}.enum entries must be primitive JSON values`;
      }
    }
  }

  if (raw.const !== undefined && !isPrimitive(raw.const)) {
    return `schema at ${path}.const must be a primitive JSON value`;
  }

  if (raw.pattern !== undefined) {
    if (typeof raw.pattern !== "string" || raw.pattern.length > MAX_PATTERN_LENGTH) {
      return `schema at ${path}.pattern must be a string <= ${MAX_PATTERN_LENGTH} chars`;
    }
    if (NESTED_QUANTIFIER_RE.test(raw.pattern)) {
      return `schema at ${path}.pattern contains disallowed nested quantifiers`;
    }
    try {
      new RegExp(raw.pattern);
    } catch (err) {
      return `schema at ${path}.pattern is invalid regex: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  if (raw.properties !== undefined) {
    if (!isPlainRecord(raw.properties)) {
      return `schema at ${path}.properties must be an object`;
    }
    for (const [key, child] of Object.entries(raw.properties)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        return `schema at ${path}.properties contains forbidden key "${key}"`;
      }
      const err = validateSchemaNode(child, `${path}.properties.${key}`, depth + 1);
      if (err) return err;
    }
  }

  if (raw.required !== undefined) {
    if (!Array.isArray(raw.required) || !raw.required.every((k) => typeof k === "string")) {
      return `schema at ${path}.required must be an array of strings`;
    }
  }

  if (raw.propertyNames !== undefined) {
    const err = validateSchemaNode(raw.propertyNames, `${path}.propertyNames`, depth + 1);
    if (err) return err;
    if (!isStrictlyDeclassifiableStringSchema(raw.propertyNames as JsonSchema)) {
      return `schema at ${path}.propertyNames must constrain keys to a strictly declassifiable string schema (enum, const, ISO date/time format, or strict anchored identifier pattern)`;
    }
  }

  if (raw.additionalProperties !== undefined) {
    if (raw.additionalProperties === true) {
      return `schema at ${path}.additionalProperties cannot be true for quarantined extraction (use false or a schema paired with a strict propertyNames constraint)`;
    }
    if (typeof raw.additionalProperties !== "boolean") {
      const err = validateSchemaNode(
        raw.additionalProperties,
        `${path}.additionalProperties`,
        depth + 1,
      );
      if (err) return err;
      if (raw.propertyNames === undefined) {
        return `schema at ${path}.additionalProperties requires a strict declassifiable propertyNames constraint (enum, const, ISO date/time format, or strict anchored identifier pattern)`;
      }
    }
  }

  if (raw.items !== undefined) {
    const err = validateSchemaNode(raw.items, `${path}.items`, depth + 1);
    if (err) return err;
  }

  for (const branchKey of ["anyOf", "oneOf"] as const) {
    const branches = raw[branchKey];
    if (branches !== undefined) {
      if (!Array.isArray(branches) || branches.length === 0) {
        return `schema at ${path}.${branchKey} must be a non-empty array`;
      }
      for (let i = 0; i < branches.length; i++) {
        const err = validateSchemaNode(branches[i], `${path}.${branchKey}[${i}]`, depth + 1);
        if (err) return err;
      }
    }
  }

  return null;
}

/** Validates that a caller-supplied JSON Schema definition is well-formed and safe. */
export function validateJsonSchemaDefinition(
  raw: unknown,
):
  | { readonly ok: true; readonly schema: JsonSchema }
  | { readonly ok: false; readonly error: string } {
  const err = validateSchemaNode(raw, "$", 0);
  if (err) return { ok: false, error: err };
  return { ok: true, schema: raw as JsonSchema };
}

function formatPath(path: readonly (string | number)[]): string {
  if (path.length === 0) return "$";
  return `$${path.map((seg) => (typeof seg === "number" ? `[${seg}]` : `.${seg}`)).join("")}`;
}

function matchesJsonType(value: unknown, expected: JsonSchemaPrimitiveType): boolean {
  switch (expected) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "string":
      return typeof value === "string";
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainRecord(value);
  }
}

function validateAndClassifyNode(
  value: unknown,
  schema: JsonSchema,
  path: readonly (string | number)[],
  depth: number,
): SchemaValidationResult {
  if (depth > MAX_VALUE_DEPTH) {
    return { ok: false, error: `${formatPath(path)}: exceeds maximum nesting depth` };
  }

  // Handle `anyOf` / `oneOf` combinators first.
  if (schema.anyOf) {
    for (const branch of schema.anyOf) {
      const res = validateAndClassifyNode(value, branch, path, depth + 1);
      if (res.ok) return res;
    }
    return { ok: false, error: `${formatPath(path)}: value did not match any branch in anyOf` };
  }

  if (schema.oneOf) {
    const matches: Array<{ value: unknown; freeTextLeaves: readonly FreeTextLeaf[] }> = [];
    for (const branch of schema.oneOf) {
      const res = validateAndClassifyNode(value, branch, path, depth + 1);
      if (res.ok) matches.push({ value: res.value, freeTextLeaves: res.freeTextLeaves });
    }
    const matched = matches[0];
    if (matches.length !== 1 || !matched) {
      return {
        ok: false,
        error: `${formatPath(path)}: value matched ${matches.length} branches in oneOf (expected exactly 1)`,
      };
    }
    return { ok: true, value: matched.value, freeTextLeaves: matched.freeTextLeaves };
  }

  // Check `const`
  if (schema.const !== undefined) {
    if (!Object.is(value, schema.const)) {
      return {
        ok: false,
        error: `${formatPath(path)}: expected const ${JSON.stringify(schema.const)}`,
      };
    }
    return { ok: true, value, freeTextLeaves: [] };
  }

  // Check `enum`
  if (schema.enum !== undefined) {
    if (!schema.enum.some((entry) => Object.is(value, entry))) {
      return {
        ok: false,
        error: `${formatPath(path)}: value is not in enum [${schema.enum.map((e) => JSON.stringify(e)).join(", ")}]`,
      };
    }
    return { ok: true, value, freeTextLeaves: [] };
  }

  // Check `type`
  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some((t) => matchesJsonType(value, t))) {
      return {
        ok: false,
        error: `${formatPath(path)}: expected type ${allowed.join(" | ")}`,
      };
    }
  }

  // Primitive non-string types are always declassifiable (`trusted`).
  if (value === null || typeof value === "boolean") {
    return { ok: true, value, freeTextLeaves: [] };
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return { ok: false, error: `${formatPath(path)}: number must be finite` };
    }
    if (schema.minimum !== undefined && value < schema.minimum) {
      return { ok: false, error: `${formatPath(path)}: must be >= ${schema.minimum}` };
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      return { ok: false, error: `${formatPath(path)}: must be <= ${schema.maximum}` };
    }
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) {
      return { ok: false, error: `${formatPath(path)}: must be > ${schema.exclusiveMinimum}` };
    }
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) {
      return { ok: false, error: `${formatPath(path)}: must be < ${schema.exclusiveMaximum}` };
    }
    if (schema.multipleOf !== undefined && schema.multipleOf > 0) {
      const ratio = value / schema.multipleOf;
      if (Math.abs(ratio - Math.round(ratio)) > 1e-9) {
        return {
          ok: false,
          error: `${formatPath(path)}: must be a multiple of ${schema.multipleOf}`,
        };
      }
    }
    return { ok: true, value, freeTextLeaves: [] };
  }

  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      return { ok: false, error: `${formatPath(path)}: length must be >= ${schema.minLength}` };
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      return { ok: false, error: `${formatPath(path)}: length must be <= ${schema.maxLength}` };
    }

    let declassifiable = false;

    if (schema.format === "date") {
      if (!isStrictIsoDate(value)) {
        return { ok: false, error: `${formatPath(path)}: invalid ISO-8601 date (YYYY-MM-DD)` };
      }
      declassifiable = true;
    } else if (schema.format === "date-time") {
      if (!isStrictIsoDateTime(value)) {
        return { ok: false, error: `${formatPath(path)}: invalid ISO-8601 date-time` };
      }
      declassifiable = true;
    } else if (schema.format === "time") {
      if (!isStrictIsoTime(value)) {
        return { ok: false, error: `${formatPath(path)}: invalid ISO-8601 time` };
      }
      declassifiable = true;
    }

    if (schema.pattern !== undefined) {
      const re = new RegExp(schema.pattern);
      if (!re.test(value)) {
        return {
          ok: false,
          error: `${formatPath(path)}: string did not match pattern ${schema.pattern}`,
        };
      }
      if (
        isStrictIdentifierPattern(schema.pattern) &&
        new RegExp(`^(?:${schema.pattern})$`).test(value) &&
        value.length <= MAX_STRICT_IDENTIFIER_LENGTH &&
        STRICT_IDENTIFIER_VALUE_RE.test(value)
      ) {
        declassifiable = true;
      }
    }

    return {
      ok: true,
      value,
      freeTextLeaves: declassifiable ? [] : [{ path, value }],
    };
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      return {
        ok: false,
        error: `${formatPath(path)}: array length must be >= ${schema.minItems}`,
      };
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      return {
        ok: false,
        error: `${formatPath(path)}: array length must be <= ${schema.maxItems}`,
      };
    }
    if (!schema.items) {
      return { ok: false, error: `${formatPath(path)}: array schema must declare items` };
    }
    const out: unknown[] = [];
    const leaves: FreeTextLeaf[] = [];
    for (let i = 0; i < value.length; i++) {
      const itemRes = validateAndClassifyNode(value[i], schema.items, [...path, i], depth + 1);
      if (!itemRes.ok) return itemRes;
      out.push(itemRes.value);
      leaves.push(...itemRes.freeTextLeaves);
    }
    return { ok: true, value: out, freeTextLeaves: leaves };
  }

  if (isPlainRecord(value)) {
    const props = schema.properties ?? {};
    const required = schema.required ?? [];
    for (const reqKey of required) {
      if (!Object.hasOwn(value, reqKey) || value[reqKey] === undefined) {
        return { ok: false, error: `${formatPath([...path, reqKey])}: required property missing` };
      }
    }

    // Fail closed: reject undeclared properties unless `additionalProperties` is explicitly a schema
    // paired with a strictly declassifiable `propertyNames` constraint.
    // Even `additionalProperties: true` is disallowed for untrusted data extraction so free text
    // cannot be smuggled in unvalidated keys or values.
    const extraSchema =
      typeof schema.additionalProperties === "object" && schema.additionalProperties !== null
        ? schema.additionalProperties
        : null;

    const out: Record<string, unknown> = {};
    const leaves: FreeTextLeaf[] = [];

    for (const [key, propVal] of Object.entries(value)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        return { ok: false, error: `${formatPath(path)}: forbidden property name` };
      }

      if (schema.propertyNames !== undefined) {
        const keyRes = validateAndClassifyNode(key, schema.propertyNames, path, depth + 1);
        if (!keyRes.ok) {
          return {
            ok: false,
            error: `${formatPath(path)}: property name did not satisfy propertyNames constraint`,
          };
        }
        if (keyRes.freeTextLeaves.length > 0) {
          return {
            ok: false,
            error: `${formatPath(path)}: property name is not strictly declassifiable`,
          };
        }
      }

      const isDeclared = Object.hasOwn(props, key);
      let propSchema: JsonSchema | undefined;
      if (isDeclared) {
        propSchema = props[key];
      } else if (extraSchema) {
        if (schema.propertyNames === undefined) {
          return {
            ok: false,
            error: `${formatPath(path)}: additionalProperties requires a strict propertyNames constraint`,
          };
        }
        propSchema = extraSchema;
      }

      if (!propSchema) {
        return {
          ok: false,
          error: `${formatPath(path)}: unexpected property not declared in schema`,
        };
      }

      const childRes = validateAndClassifyNode(propVal, propSchema, [...path, key], depth + 1);
      if (!childRes.ok) return childRes;
      out[key] = childRes.value;
      leaves.push(...childRes.freeTextLeaves);
    }

    return { ok: true, value: out, freeTextLeaves: leaves };
  }

  return { ok: false, error: `${formatPath(path)}: unsupported JSON value` };
}

/**
 * Validates `value` against `schema` and collects every free-text string leaf
 * that cannot be declassified as `trusted`.
 */
export function validateAndClassifyValue(
  value: unknown,
  schema: JsonSchema,
): SchemaValidationResult {
  return validateAndClassifyNode(value, schema, [], 0);
}
