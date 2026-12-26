import { randomUUID } from "node:crypto";
import { z } from "zod";
import { validateIntegrationHttpUrl } from "../integrations/helpers.ts";
import { fetchBounded, readBoundedBody, redactSecretText } from "../integrations/http.ts";
import { formatUntrustedOutput } from "../integrations/output.ts";
import type { SparkyFitnessConfig } from "./integration.ts";

export type SparkyFitnessFetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface SparkyFitnessClientOptions {
  fetchImpl?: SparkyFitnessFetchFn;
  env?: Record<string, string | undefined>;
  now?: () => number;
}

export const SPARKYFITNESS_SCALAR_ENTRY_TYPES = [
  "water",
  "weight",
  "step",
  "Active Calories",
] as const;
export type SparkyFitnessScalarEntryType = (typeof SPARKYFITNESS_SCALAR_ENTRY_TYPES)[number];

const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_NUTRITION_DAYS = 14;
const MAX_FOOD_ENTRIES = 50;
const MAX_WORKOUT_ENTRIES = 50;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const SOURCE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})$/;

const NumericLikeSchema = z.union([
  z.number().finite(),
  z
    .string()
    .regex(/^-?\d+(?:\.\d+)?$/)
    .transform((v) => Number(v)),
]);

const OptionalNumericSchema = NumericLikeSchema.nullable().optional();

const NamedFoodSchema = z
  .object({
    id: z.union([z.string(), z.number()]).nullable().optional(),
    name: z.string().nullable().optional(),
    brand: z.string().nullable().optional(),
  })
  .passthrough();

const SparkyFoodEntryApiSchema = z
  .object({
    id: z.union([z.string().min(1), z.number().int()]).optional(),
    food_name: z.string().nullable().optional(),
    name: z.string().nullable().optional(),
    food: NamedFoodSchema.nullable().optional(),
    meal_type: z.string().nullable().optional(),
    quantity: OptionalNumericSchema,
    unit: z.string().nullable().optional(),
    calories: OptionalNumericSchema,
    protein: OptionalNumericSchema,
    carbs: OptionalNumericSchema,
    fat: OptionalNumericSchema,
    fiber: OptionalNumericSchema,
    entry_date: z.string().nullable().optional(),
  })
  .passthrough();

const SparkyCalorieBalanceApiSchema = z
  .object({
    eaten: OptionalNumericSchema,
    burned: OptionalNumericSchema,
    exercise: OptionalNumericSchema,
    goal: OptionalNumericSchema,
    target: OptionalNumericSchema,
    remaining: OptionalNumericSchema,
    net: OptionalNumericSchema,
  })
  .passthrough();

const SparkySupplementTotalsApiSchema = z
  .object({
    calories: OptionalNumericSchema,
    protein: OptionalNumericSchema,
    carbs: OptionalNumericSchema,
    fat: OptionalNumericSchema,
  })
  .passthrough();

const SparkyGoalApiSchema = z
  .object({
    id: z.union([z.string(), z.number()]).nullable().optional(),
    calories: OptionalNumericSchema,
    protein: OptionalNumericSchema,
    carbs: OptionalNumericSchema,
    fat: OptionalNumericSchema,
    fiber: OptionalNumericSchema,
    sugar: OptionalNumericSchema,
    sodium: OptionalNumericSchema,
    water_goal_ml: OptionalNumericSchema,
    exercise_calories_goal: OptionalNumericSchema,
    steps_goal: OptionalNumericSchema,
    start_date: z.string().nullable().optional(),
    end_date: z.string().nullable().optional(),
    calorie_cycling: z
      .object({
        status: z.string().nullable().optional(),
        day_type: z.string().nullable().optional(),
        base_target: OptionalNumericSchema,
        cycled_target: OptionalNumericSchema,
      })
      .passthrough()
      .nullable()
      .optional(),
  })
  .passthrough();

const SparkyExerciseRefSchema = z
  .object({
    id: z.union([z.string(), z.number()]).nullable().optional(),
    name: z.string().nullable().optional(),
    category: z.string().nullable().optional(),
  })
  .passthrough();

const SparkyExerciseEntryApiSchema = z
  .object({
    id: z.union([z.string().min(1), z.number().int()]).optional(),
    exercise_name: z.string().nullable().optional(),
    name: z.string().nullable().optional(),
    activity_type: z.string().nullable().optional(),
    activityType: z.string().nullable().optional(),
    exercise: SparkyExerciseRefSchema.nullable().optional(),
    category: z.string().nullable().optional(),
    duration_minutes: OptionalNumericSchema,
    duration: OptionalNumericSchema,
    calories_burned: OptionalNumericSchema,
    caloriesBurned: OptionalNumericSchema,
    distance_km: OptionalNumericSchema,
    distance: OptionalNumericSchema,
    entry_date: z.string().nullable().optional(),
    date: z.string().nullable().optional(),
    source: z.string().nullable().optional(),
    notes: z.string().nullable().optional(),
    sets: z.array(z.unknown()).nullable().optional(),
  })
  .passthrough();

const SparkyDailySummaryApiSchema = z
  .object({
    goals: SparkyGoalApiSchema.nullable().optional(),
    adjustedGoals: SparkyGoalApiSchema.nullable().optional(),
    foodEntries: z.array(SparkyFoodEntryApiSchema).nullable().optional(),
    exerciseSessions: z.array(SparkyExerciseEntryApiSchema).nullable().optional(),
    waterIntake: OptionalNumericSchema,
    stepCalories: OptionalNumericSchema,
    calorieBalance: SparkyCalorieBalanceApiSchema.nullable().optional(),
    supplementTotals: SparkySupplementTotalsApiSchema.nullable().optional(),
  })
  .passthrough();

const SparkyDailyRangeRowApiSchema = z
  .object({
    date: z.string().min(1),
    eaten: OptionalNumericSchema,
    calories: OptionalNumericSchema,
    burned: OptionalNumericSchema,
    exercise: OptionalNumericSchema,
    goal: OptionalNumericSchema,
    target: OptionalNumericSchema,
    remaining: OptionalNumericSchema,
    net: OptionalNumericSchema,
    protein: OptionalNumericSchema,
    carbs: OptionalNumericSchema,
    fat: OptionalNumericSchema,
    water_ml: OptionalNumericSchema,
    waterIntake: OptionalNumericSchema,
    calorieBalance: SparkyCalorieBalanceApiSchema.nullable().optional(),
  })
  .passthrough();

const SparkyDailyRangeResponseApiSchema = z.union([
  z.array(SparkyDailyRangeRowApiSchema),
  z
    .object({
      days: z.array(SparkyDailyRangeRowApiSchema),
    })
    .passthrough(),
  z
    .object({
      items: z.array(SparkyDailyRangeRowApiSchema),
    })
    .passthrough(),
]);

const SparkyExerciseListResponseApiSchema = z.union([
  z.array(SparkyExerciseEntryApiSchema),
  z
    .object({
      entries: z.array(SparkyExerciseEntryApiSchema),
    })
    .passthrough(),
  z
    .object({
      exerciseSessions: z.array(SparkyExerciseEntryApiSchema),
    })
    .passthrough(),
  z
    .object({
      items: z.array(SparkyExerciseEntryApiSchema),
    })
    .passthrough(),
]);

const SparkyGoalResponseApiSchema = z.union([SparkyGoalApiSchema, z.null()]);

export const SPARKYFITNESS_MEAL_TYPES = ["Breakfast", "Lunch", "Dinner", "Snacks"] as const;
export type SparkyFitnessMealType = (typeof SPARKYFITNESS_MEAL_TYPES)[number];

const ENTRY_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const BARCODE_RE = /^[A-Za-z0-9_-]{4,64}$/;

const SparkyFoodVariantApiSchema = z
  .object({
    id: z.union([z.string(), z.number()]).optional(),
    serving_size: z.union([z.number(), z.string()]).nullable().optional(),
    serving_unit: z.string().nullable().optional(),
    calories: z.union([z.number(), z.string()]).nullable().optional(),
    protein: z.union([z.number(), z.string()]).nullable().optional(),
    carbs: z.union([z.number(), z.string()]).nullable().optional(),
    fat: z.union([z.number(), z.string()]).nullable().optional(),
    is_default: z.boolean().nullable().optional(),
  })
  .passthrough();

const SparkyFoodItemApiSchema = z
  .object({
    id: z.union([z.string(), z.number()]).optional(),
    name: z.string().nullable().optional(),
    food_name: z.string().nullable().optional(),
    brand: z.string().nullable().optional(),
    brand_name: z.string().nullable().optional(),
    calories: z.union([z.number(), z.string()]).nullable().optional(),
    protein: z.union([z.number(), z.string()]).nullable().optional(),
    carbs: z.union([z.number(), z.string()]).nullable().optional(),
    fat: z.union([z.number(), z.string()]).nullable().optional(),
    serving_size: z.union([z.number(), z.string()]).nullable().optional(),
    serving_unit: z.string().nullable().optional(),
    default_variant: SparkyFoodVariantApiSchema.nullable().optional(),
    variants: z.array(SparkyFoodVariantApiSchema).nullable().optional(),
  })
  .passthrough();

const SparkyFoodSearchResponseSchema = z.union([
  z.array(SparkyFoodItemApiSchema),
  z
    .object({
      foods: z.array(SparkyFoodItemApiSchema).optional(),
      items: z.array(SparkyFoodItemApiSchema).optional(),
    })
    .passthrough(),
  SparkyFoodItemApiSchema,
]);

const SparkyFoodEntryResponseSchema = z
  .object({
    id: z.union([z.string(), z.number()]).optional(),
    entry_date: z.string().nullable().optional(),
    meal_type: z.string().nullable().optional(),
    food_name: z.string().nullable().optional(),
    calories: z.union([z.number(), z.string()]).nullable().optional(),
    protein: z.union([z.number(), z.string()]).nullable().optional(),
    carbs: z.union([z.number(), z.string()]).nullable().optional(),
    fat: z.union([z.number(), z.string()]).nullable().optional(),
  })
  .passthrough();

const SparkyHealthDataResponseApiSchema = z
  .object({
    message: z.string().nullable().optional(),
    processed: z
      .array(
        z
          .object({
            type: z.string().nullable().optional(),
            status: z.string().nullable().optional(),
            data: z
              .object({
                id: z.union([z.string(), z.number()]).nullable().optional(),
                entry_date: z.string().nullable().optional(),
              })
              .passthrough()
              .nullable()
              .optional(),
          })
          .passthrough(),
      )
      .optional(),
    errors: z
      .array(
        z
          .object({
            error: z.string().nullable().optional(),
            message: z.string().nullable().optional(),
          })
          .passthrough(),
      )
      .optional(),
    skipped: z.array(z.unknown()).optional(),
  })
  .passthrough();

export function assertValidDate(raw: string, label = "date"): string {
  const trimmed = raw.trim();
  const match = DATE_RE.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid ${label}: expected YYYY-MM-DD`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar ${label}: ${trimmed}`);
  }
  return trimmed;
}

export function assertValidIsoTimestamp(raw: string, label = "timestamp"): string {
  const trimmed = raw.trim();
  if (!ISO_TIMESTAMP_RE.test(trimmed) || Number.isNaN(Date.parse(trimmed))) {
    throw new Error(`Invalid ${label}: expected ISO 8601 timestamp with timezone`);
  }
  return trimmed;
}

export function assertValidSourceId(raw: string): string {
  const trimmed = raw.trim();
  if (!SOURCE_ID_RE.test(trimmed)) {
    throw new Error(
      "Invalid source_id: expected 1-128 alphanumeric, dot, underscore, colon, or hyphen characters",
    );
  }
  return trimmed;
}

function formatUtcDate(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function clipText(
  value: string | null | undefined,
  maxChars: number,
): { text: string; clipped: boolean } {
  const normalized = (value ?? "").replace(/\r\n/g, "\n").trim();
  if (normalized.length <= maxChars) return { text: normalized, clipped: false };
  return { text: `${normalized.slice(0, Math.max(1, maxChars - 1))}…`, clipped: true };
}

/**
 * Formats a SparkyFitness payload inside an untrusted `<external_data>` envelope
 * while strictly enforcing `maxChars` total output length and preventing XML tag breakout.
 */
export function formatUntrustedSparkyFitnessOutput(
  kind: string,
  payload: Record<string, unknown>,
  maxChars: number,
): string {
  const fallbackFields: Record<string, unknown> = {};
  if (typeof payload.date === "string") fallbackFields.date = payload.date;
  return formatUntrustedOutput("sparkyfitness", kind, payload, {
    maxChars,
    sourceLabel: "SparkyFitness",
    trimmableKeys: ["entries", "workouts", "days"],
    fallbackFields,
    fallbackMessage:
      "SparkyFitness output exceeded max_output_chars limit; narrow date range or limit.",
  });
}

function sanitizeErrorSnippet(raw: string | null | undefined, secret: string): string {
  const cleaned = clipText(raw ?? "unknown error", 160).text;
  return redactSecretText(cleaned, [secret]);
}

function normalizeGoalFields(
  goal: z.infer<typeof SparkyGoalApiSchema> | null | undefined,
): Record<string, unknown> | null {
  if (!goal) return null;
  const out: Record<string, unknown> = {};
  if (typeof goal.calories === "number") out.calories = Math.round(goal.calories);
  if (typeof goal.protein === "number") out.protein_g = round1(goal.protein);
  if (typeof goal.carbs === "number") out.carbs_g = round1(goal.carbs);
  if (typeof goal.fat === "number") out.fat_g = round1(goal.fat);
  if (typeof goal.fiber === "number") out.fiber_g = round1(goal.fiber);
  if (typeof goal.sugar === "number") out.sugar_g = round1(goal.sugar);
  if (typeof goal.sodium === "number") out.sodium_mg = Math.round(goal.sodium);
  if (typeof goal.water_goal_ml === "number") out.water_goal_ml = Math.round(goal.water_goal_ml);
  if (typeof goal.exercise_calories_goal === "number") {
    out.exercise_calories_goal = Math.round(goal.exercise_calories_goal);
  }
  if (typeof goal.steps_goal === "number") out.steps_goal = Math.round(goal.steps_goal);
  if (goal.calorie_cycling) {
    out.calorie_cycling = {
      ...(goal.calorie_cycling.status
        ? { status: clipText(goal.calorie_cycling.status, 48).text }
        : {}),
      ...(goal.calorie_cycling.day_type
        ? { day_type: clipText(goal.calorie_cycling.day_type, 32).text }
        : {}),
      ...(typeof goal.calorie_cycling.base_target === "number"
        ? { base_target: Math.round(goal.calorie_cycling.base_target) }
        : {}),
      ...(typeof goal.calorie_cycling.cycled_target === "number"
        ? { cycled_target: Math.round(goal.calorie_cycling.cycled_target) }
        : {}),
    };
  }
  return Object.keys(out).length > 0 ? out : null;
}

export class SparkyFitnessClient {
  private readonly config: SparkyFitnessConfig;
  private readonly fetchImpl: SparkyFitnessFetchFn;
  private readonly env: Record<string, string | undefined>;
  private readonly now: () => number;

  constructor(config: SparkyFitnessConfig, options: SparkyFitnessClientOptions = {}) {
    this.config = config;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.env = options.env ?? process.env;
    this.now = options.now ?? Date.now;
  }

  get maxOutputChars(): number {
    return this.config.max_output_chars;
  }

  private resolveBaseUrl(): string {
    const raw = this.config.base_url.trim();
    if (!raw) {
      throw new Error(
        "SparkyFitness base_url is not configured (set sparkyfitness.base_url in agent.local.yaml or SPARKYFITNESS_BASE_URL)",
      );
    }
    const err = validateIntegrationHttpUrl(
      raw,
      this.config.allow_insecure_local,
      "SparkyFitness base_url",
    );
    if (err) {
      throw new Error(err);
    }
    return raw.replace(/\/+$/, "");
  }

  private resolveApiKey(): string {
    const apiKey = (this.env[this.config.api_key_env] ?? "").trim();
    if (!apiKey) {
      throw new Error(
        `SparkyFitness API key is not configured: set ${this.config.api_key_env} in .env.local (managed by Varlock)`,
      );
    }
    return apiKey;
  }

  private async requestJson<T>(
    path: string,
    schema: z.ZodType<T>,
    options: {
      method?: "GET" | "POST";
      body?: unknown;
      extraHeaders?: Record<string, string>;
    } = {},
  ): Promise<{ data: T; apiKey: string }> {
    const baseUrl = this.resolveBaseUrl();
    const apiKey = this.resolveApiKey();
    const method = options.method ?? "GET";
    const url = `${baseUrl}${path}`;

    const response = await fetchBounded(url, {
      method,
      redirect: "manual",
      timeoutMs: this.config.timeout_ms,
      fetchImpl: this.fetchImpl,
      label: "SparkyFitness",
      secrets: [apiKey],
      headers: {
        "X-API-Key": apiKey,
        Accept: "application/json",
        "User-Agent": "personal-agent-sparkyfitness/1.0",
        ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(options.extraHeaders ?? {}),
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });

    if (response.status >= 300 && response.status < 400) {
      throw new Error(
        `SparkyFitness request refused redirect (HTTP ${response.status}); configure the canonical sparkyfitness.base_url`,
      );
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error(
        `SparkyFitness authentication failed (HTTP ${response.status}): verify ${this.config.api_key_env} and its permissions`,
      );
    }
    if (response.status === 404) {
      throw new Error("SparkyFitness resource not found (HTTP 404)");
    }
    if (response.status === 429) {
      throw new Error("SparkyFitness rate limit exceeded (HTTP 429); retry shortly");
    }
    if (!response.ok) {
      throw new Error(`SparkyFitness API request failed (HTTP ${response.status})`);
    }

    const { text, exceeded } = await readBoundedBody(response, MAX_RESPONSE_BYTES);
    if (exceeded) {
      throw new Error(
        `SparkyFitness response exceeded ${MAX_RESPONSE_BYTES} byte limit; narrow query or date range`,
      );
    }

    let rawJson: unknown;
    try {
      rawJson = text.trim() ? JSON.parse(text) : null;
    } catch {
      throw new Error("SparkyFitness returned invalid JSON");
    }

    const parsed = schema.safeParse(rawJson);
    if (!parsed.success) {
      throw new Error("SparkyFitness returned an unexpected response schema");
    }
    return { data: parsed.data, apiKey };
  }

  async getNutritionSummary(input: {
    date?: string;
    days?: number;
    limit?: number;
  }): Promise<Record<string, unknown>> {
    const endDate = input.date ? assertValidDate(input.date, "date") : formatUtcDate(this.now());
    const days = Math.min(Math.max(input.days ?? 1, 1), MAX_NUTRITION_DAYS);
    const limit = Math.min(Math.max(input.limit ?? 25, 1), MAX_FOOD_ENTRIES);

    if (days > 1) {
      const endMs = Date.parse(`${endDate}T00:00:00Z`);
      const startDate = formatUtcDate(endMs - (days - 1) * 86_400_000);
      const params = new URLSearchParams({ startDate, endDate });
      const { data } = await this.requestJson(
        `/api/daily-summary/range?${params.toString()}`,
        SparkyDailyRangeResponseApiSchema,
      );
      const rows: z.infer<typeof SparkyDailyRangeRowApiSchema>[] = Array.isArray(data)
        ? data
        : "days" in data && Array.isArray(data.days)
          ? data.days
          : "items" in data && Array.isArray(data.items)
            ? data.items
            : [];
      const truncated = rows.length > MAX_NUTRITION_DAYS;
      const normalizedDays = rows.slice(0, MAX_NUTRITION_DAYS).map((row) => {
        const balance = row.calorieBalance;
        const eaten = row.eaten ?? row.calories ?? balance?.eaten;
        const burned = row.burned ?? row.exercise ?? balance?.burned ?? balance?.exercise;
        const goal = row.goal ?? row.target ?? balance?.goal ?? balance?.target;
        const water = row.water_ml ?? row.waterIntake;
        return {
          date: row.date,
          ...(typeof eaten === "number" ? { calories_eaten: Math.round(eaten) } : {}),
          ...(typeof burned === "number" ? { calories_burned: Math.round(burned) } : {}),
          ...(typeof goal === "number" ? { calories_goal: Math.round(goal) } : {}),
          ...(typeof row.protein === "number" ? { protein_g: round1(row.protein) } : {}),
          ...(typeof row.carbs === "number" ? { carbs_g: round1(row.carbs) } : {}),
          ...(typeof row.fat === "number" ? { fat_g: round1(row.fat) } : {}),
          ...(typeof water === "number" ? { water_ml: Math.round(water) } : {}),
        };
      });

      return {
        start_date: startDate,
        end_date: endDate,
        days_count: normalizedDays.length,
        truncated,
        days: normalizedDays,
      };
    }

    const params = new URLSearchParams({ date: endDate });
    const { data } = await this.requestJson(
      `/api/daily-summary?${params.toString()}`,
      SparkyDailySummaryApiSchema,
    );

    const rawEntries = data.foodEntries ?? [];
    let truncated = rawEntries.length > limit;

    let totalCalories = 0;
    let totalProtein = 0;
    let totalCarbs = 0;
    let totalFat = 0;
    for (const entry of rawEntries) {
      if (typeof entry.calories === "number") totalCalories += entry.calories;
      if (typeof entry.protein === "number") totalProtein += entry.protein;
      if (typeof entry.carbs === "number") totalCarbs += entry.carbs;
      if (typeof entry.fat === "number") totalFat += entry.fat;
    }

    const supp = data.supplementTotals;
    if (supp) {
      if (typeof supp.calories === "number") totalCalories += supp.calories;
      if (typeof supp.protein === "number") totalProtein += supp.protein;
      if (typeof supp.carbs === "number") totalCarbs += supp.carbs;
      if (typeof supp.fat === "number") totalFat += supp.fat;
    }

    const entries = rawEntries.slice(0, limit).map((entry) => {
      const name = clipText(entry.food_name || entry.name || entry.food?.name || "Food item", 120);
      const mealType = clipText(entry.meal_type, 32);
      const unit = clipText(entry.unit, 32);
      if (name.clipped || mealType.clipped || unit.clipped) truncated = true;
      return {
        ...(entry.id !== undefined ? { id: String(entry.id) } : {}),
        name: name.text,
        ...(mealType.text ? { meal_type: mealType.text } : {}),
        ...(typeof entry.quantity === "number" ? { quantity: round1(entry.quantity) } : {}),
        ...(unit.text ? { unit: unit.text } : {}),
        ...(typeof entry.calories === "number" ? { calories: Math.round(entry.calories) } : {}),
        ...(typeof entry.protein === "number" ? { protein_g: round1(entry.protein) } : {}),
        ...(typeof entry.carbs === "number" ? { carbs_g: round1(entry.carbs) } : {}),
        ...(typeof entry.fat === "number" ? { fat_g: round1(entry.fat) } : {}),
      };
    });

    const eatenCalories =
      typeof data.calorieBalance?.eaten === "number"
        ? Math.round(data.calorieBalance.eaten)
        : Math.round(totalCalories);
    const burnedCalories =
      typeof data.calorieBalance?.burned === "number"
        ? Math.round(data.calorieBalance.burned)
        : typeof data.calorieBalance?.exercise === "number"
          ? Math.round(data.calorieBalance.exercise)
          : undefined;
    const goalSummary = normalizeGoalFields(data.adjustedGoals ?? data.goals);

    return {
      date: endDate,
      totals: {
        calories_eaten: eatenCalories,
        ...(burnedCalories !== undefined ? { calories_burned: burnedCalories } : {}),
        protein_g: round1(totalProtein),
        carbs_g: round1(totalCarbs),
        fat_g: round1(totalFat),
        ...(typeof data.waterIntake === "number" ? { water_ml: Math.round(data.waterIntake) } : {}),
        ...(typeof data.stepCalories === "number"
          ? { step_calories: Math.round(data.stepCalories) }
          : {}),
      },
      ...(goalSummary ? { goals: goalSummary } : {}),
      entry_count: rawEntries.length,
      returned_entries: entries.length,
      truncated,
      entries,
    };
  }

  async getWorkoutSummary(input: {
    date?: string;
    limit?: number;
  }): Promise<Record<string, unknown>> {
    const date = input.date ? assertValidDate(input.date, "date") : formatUtcDate(this.now());
    const limit = Math.min(Math.max(input.limit ?? 20, 1), MAX_WORKOUT_ENTRIES);
    const params = new URLSearchParams({ selectedDate: date });

    const { data } = await this.requestJson(
      `/api/exercise-entries/by-date?${params.toString()}`,
      SparkyExerciseListResponseApiSchema,
    );

    const rawEntries: z.infer<typeof SparkyExerciseEntryApiSchema>[] = Array.isArray(data)
      ? data
      : "entries" in data && Array.isArray(data.entries)
        ? data.entries
        : "exerciseSessions" in data && Array.isArray(data.exerciseSessions)
          ? data.exerciseSessions
          : "items" in data && Array.isArray(data.items)
            ? data.items
            : [];

    let truncated = rawEntries.length > limit;
    let totalDurationMinutes = 0;
    let totalCaloriesBurned = 0;

    for (const item of rawEntries) {
      const duration = item.duration_minutes ?? item.duration;
      const calories = item.calories_burned ?? item.caloriesBurned;
      if (typeof duration === "number") totalDurationMinutes += duration;
      if (typeof calories === "number") totalCaloriesBurned += calories;
    }

    const workouts = rawEntries.slice(0, limit).map((item) => {
      const name = clipText(
        item.exercise_name ||
          item.name ||
          item.activity_type ||
          item.activityType ||
          item.exercise?.name ||
          "Workout",
        120,
      );
      const category = clipText(item.category || item.exercise?.category, 48);
      const source = clipText(item.source, 48);
      const notes = clipText(item.notes, 200);
      if (name.clipped || category.clipped || source.clipped || notes.clipped) {
        truncated = true;
      }
      const duration = item.duration_minutes ?? item.duration;
      const calories = item.calories_burned ?? item.caloriesBurned;
      const distance = item.distance_km ?? item.distance;

      return {
        ...(item.id !== undefined ? { id: String(item.id) } : {}),
        name: name.text,
        ...(category.text ? { category: category.text } : {}),
        ...(typeof duration === "number" ? { duration_minutes: round1(duration) } : {}),
        ...(typeof calories === "number" ? { calories_burned: Math.round(calories) } : {}),
        ...(typeof distance === "number" ? { distance_km: round1(distance) } : {}),
        ...(Array.isArray(item.sets) ? { sets_count: item.sets.length } : {}),
        ...(source.text ? { source: source.text } : {}),
        ...(notes.text ? { notes: notes.text } : {}),
      };
    });

    return {
      date,
      workout_count: rawEntries.length,
      returned_workouts: workouts.length,
      total_duration_minutes: round1(totalDurationMinutes),
      total_calories_burned: Math.round(totalCaloriesBurned),
      truncated,
      workouts,
    };
  }

  async getGoalsSummary(input: {
    date?: string;
    adjust?: boolean;
  }): Promise<Record<string, unknown>> {
    const date = input.date ? assertValidDate(input.date, "date") : formatUtcDate(this.now());
    const adjust = input.adjust ?? true;
    const params = new URLSearchParams({
      date,
      adjust: adjust ? "true" : "false",
    });

    const { data } = await this.requestJson(
      `/api/goals/for-date?${params.toString()}`,
      SparkyGoalResponseApiSchema,
    );

    const normalized = normalizeGoalFields(data);
    return {
      date,
      adjusted: adjust,
      configured: normalized !== null,
      ...(normalized ? { goals: normalized } : {}),
      truncated: false,
    };
  }

  async logEntry(input: {
    type: SparkyFitnessScalarEntryType;
    value: number;
    date?: string;
    timestamp?: string;
  }): Promise<Record<string, unknown>> {
    const date = input.date ? assertValidDate(input.date, "date") : formatUtcDate(this.now());
    const timestamp = input.timestamp
      ? assertValidIsoTimestamp(input.timestamp, "timestamp")
      : undefined;
    if (!Number.isFinite(input.value) || input.value <= 0) {
      throw new Error("SparkyFitness entry value must be a finite positive number");
    }

    const { data, apiKey } = await this.requestJson(
      "/api/health-data",
      SparkyHealthDataResponseApiSchema,
      {
        method: "POST",
        body: [
          {
            type: input.type,
            value: input.value,
            date,
            ...(timestamp ? { timestamp } : {}),
          },
        ],
      },
    );

    if (data.errors && data.errors.length > 0) {
      const first = data.errors[0];
      const reason = sanitizeErrorSnippet(first?.error ?? first?.message, apiKey);
      throw new Error(`SparkyFitness rejected log entry: ${reason}`);
    }
    if (
      data.skipped &&
      data.skipped.length > 0 &&
      (!data.processed || data.processed.length === 0)
    ) {
      throw new Error("SparkyFitness skipped log entry without persisting it");
    }

    const processed = data.processed?.[0];
    return {
      logged: true,
      type: input.type,
      value: input.value,
      date: processed?.data?.entry_date ?? date,
      ...(processed?.data?.id !== undefined && processed?.data?.id !== null
        ? { id: String(processed.data.id) }
        : {}),
    };
  }

  async logWorkout(input: {
    activityType: string;
    durationMinutes: number;
    date?: string;
    caloriesBurned?: number;
    distanceKm?: number;
    startTime?: string;
    endTime?: string;
    sourceId?: string;
  }): Promise<Record<string, unknown>> {
    const activityType = input.activityType.trim();
    if (!activityType) {
      throw new Error("Workout activity_type must not be empty");
    }
    if (!Number.isFinite(input.durationMinutes) || input.durationMinutes <= 0) {
      throw new Error("Workout duration_minutes must be a finite positive number");
    }
    const date = input.date ? assertValidDate(input.date, "date") : formatUtcDate(this.now());
    const startTime = input.startTime
      ? assertValidIsoTimestamp(input.startTime, "start_time")
      : undefined;
    const endTime = input.endTime ? assertValidIsoTimestamp(input.endTime, "end_time") : undefined;
    if (startTime && endTime && Date.parse(endTime) < Date.parse(startTime)) {
      throw new Error("end_time must be on or after start_time");
    }
    const sourceId = input.sourceId ? assertValidSourceId(input.sourceId) : `agent-${randomUUID()}`;
    const durationSeconds = Math.round(input.durationMinutes * 60);

    const { data, apiKey } = await this.requestJson(
      "/api/health-data",
      SparkyHealthDataResponseApiSchema,
      {
        method: "POST",
        extraHeaders: { "X-Workout-Model-Version": "2" },
        body: [
          {
            type: "ExerciseSession",
            source: "personal-agent",
            source_id: sourceId,
            date,
            activityType,
            duration: durationSeconds,
            ...(input.caloriesBurned !== undefined ? { caloriesBurned: input.caloriesBurned } : {}),
            ...(input.distanceKm !== undefined ? { distance: input.distanceKm } : {}),
            ...(startTime ? { startTime } : {}),
            ...(endTime ? { endTime } : {}),
          },
        ],
      },
    );

    if (data.errors && data.errors.length > 0) {
      const first = data.errors[0];
      const reason = sanitizeErrorSnippet(first?.error ?? first?.message, apiKey);
      throw new Error(`SparkyFitness rejected workout log: ${reason}`);
    }
    if (
      data.skipped &&
      data.skipped.length > 0 &&
      (!data.processed || data.processed.length === 0)
    ) {
      throw new Error("SparkyFitness skipped workout log without persisting it");
    }

    const processed = data.processed?.[0];
    return {
      logged: true,
      activity_type: clipText(activityType, 100).text,
      date: processed?.data?.entry_date ?? date,
      duration_minutes: round1(input.durationMinutes),
      ...(input.caloriesBurned !== undefined
        ? { calories_burned: Math.round(input.caloriesBurned) }
        : {}),
      ...(input.distanceKm !== undefined ? { distance_km: round1(input.distanceKm) } : {}),
      source_id: sourceId,
      ...(processed?.data?.id !== undefined && processed?.data?.id !== null
        ? { id: String(processed.data.id) }
        : {}),
    };
  }

  async searchFoods(input: {
    query?: string;
    barcode?: string;
    limit?: number;
  }): Promise<Record<string, unknown>> {
    const query = input.query?.trim();
    const barcode = input.barcode?.trim();
    if (!query && !barcode) {
      throw new Error("Provide either query or barcode to search SparkyFitness foods");
    }
    if (barcode && !BARCODE_RE.test(barcode)) {
      throw new Error("Invalid barcode: expected 4..64 alphanumeric characters");
    }
    const limit = Math.min(Math.max(input.limit ?? 15, 1), 25);

    const apiPath = barcode
      ? `/api/foods/barcode/${encodeURIComponent(barcode)}`
      : `/api/foods/search?${new URLSearchParams({
          name: query ?? "",
          broadMatch: "true",
          checkCustom: "true",
        }).toString()}`;

    const { data } = await this.requestJson(apiPath, SparkyFoodSearchResponseSchema);
    const rawList: Array<z.infer<typeof SparkyFoodItemApiSchema>> = Array.isArray(data)
      ? data
      : "foods" in data && Array.isArray(data.foods)
        ? data.foods
        : "items" in data && Array.isArray(data.items)
          ? data.items
          : [data as z.infer<typeof SparkyFoodItemApiSchema>];

    let truncated = rawList.length > limit;
    const foods = rawList.slice(0, limit).map((item) => {
      const defVar =
        item.default_variant ??
        item.variants?.find((v) => v.is_default) ??
        item.variants?.[0] ??
        null;
      const name = clipText(item.name || item.food_name || "Unnamed food", 140);
      const brand =
        item.brand || item.brand_name ? clipText(item.brand || item.brand_name, 80) : null;
      if (name.clipped || brand?.clipped) truncated = true;
      const num = (v: number | string | null | undefined): number | undefined => {
        if (typeof v === "number" && Number.isFinite(v)) return round1(v);
        if (typeof v === "string" && v.trim() !== "") {
          const n = Number(v);
          if (Number.isFinite(n)) return round1(n);
        }
        return undefined;
      };
      const calories = num(defVar?.calories ?? item.calories);
      const protein = num(defVar?.protein ?? item.protein);
      const carbs = num(defVar?.carbs ?? item.carbs);
      const fat = num(defVar?.fat ?? item.fat);
      const servingSize = num(defVar?.serving_size ?? item.serving_size);
      const servingUnit = defVar?.serving_unit ?? item.serving_unit ?? undefined;
      return {
        ...(item.id !== undefined ? { id: String(item.id) } : {}),
        ...(defVar?.id !== undefined ? { variant_id: String(defVar.id) } : {}),
        name: name.text,
        ...(brand?.text ? { brand: brand.text } : {}),
        ...(calories !== undefined ? { calories } : {}),
        ...(protein !== undefined ? { protein_g: protein } : {}),
        ...(carbs !== undefined ? { carbs_g: carbs } : {}),
        ...(fat !== undefined ? { fat_g: fat } : {}),
        ...(servingSize !== undefined ? { serving_size: servingSize } : {}),
        ...(servingUnit ? { serving_unit: servingUnit } : {}),
      };
    });

    return {
      ...(query ? { query } : {}),
      ...(barcode ? { barcode } : {}),
      total: rawList.length,
      count: foods.length,
      truncated,
      items: foods,
    };
  }

  async logFood(input: {
    mealType: SparkyFitnessMealType;
    date?: string;
    entryTime?: string;
    foodId?: string;
    variantId?: string;
    foodName?: string;
    brandName?: string;
    calories?: number;
    protein?: number;
    carbs?: number;
    fat?: number;
    dietaryFiber?: number;
    sugars?: number;
    sodium?: number;
    quantity?: number;
    unit?: string;
    servingSize?: number;
    servingUnit?: string;
    notes?: string;
  }): Promise<Record<string, unknown>> {
    const foodId = input.foodId?.trim() || undefined;
    const foodName = input.foodName?.trim() || undefined;
    if (!foodId && (!foodName || input.calories === undefined)) {
      throw new Error(
        "Provide either food_id (from sparkyfitness_food_search) or both food_name and calories",
      );
    }
    const entryDate = input.date ? assertValidDate(input.date, "date") : formatUtcDate(this.now());
    const entryTime = input.entryTime?.trim() || undefined;
    if (entryTime && !ENTRY_TIME_RE.test(entryTime)) {
      throw new Error("Invalid entry_time: expected 24-hour HH:MM format");
    }
    const quantity = input.quantity ?? 1;
    if (!Number.isFinite(quantity) || quantity <= 0) {
      throw new Error("quantity must be a finite positive number");
    }

    const body: Record<string, unknown> = {
      meal_type: input.mealType,
      entry_date: entryDate,
      quantity,
      unit: input.unit?.trim() || "serving",
      source: "personal-agent",
      ...(entryTime ? { entry_time: entryTime } : {}),
      ...(foodId ? { food_id: foodId } : {}),
      ...(input.variantId?.trim() ? { variant_id: input.variantId.trim() } : {}),
      ...(foodName ? { food_name: foodName } : {}),
      ...(input.brandName?.trim() ? { brand_name: input.brandName.trim() } : {}),
      ...(input.calories !== undefined ? { calories: input.calories } : {}),
      ...(input.protein !== undefined ? { protein: input.protein } : {}),
      ...(input.carbs !== undefined ? { carbs: input.carbs } : {}),
      ...(input.fat !== undefined ? { fat: input.fat } : {}),
      ...(input.dietaryFiber !== undefined ? { dietary_fiber: input.dietaryFiber } : {}),
      ...(input.sugars !== undefined ? { sugars: input.sugars } : {}),
      ...(input.sodium !== undefined ? { sodium: input.sodium } : {}),
      ...(input.servingSize !== undefined ? { serving_size: input.servingSize } : {}),
      ...(input.servingUnit?.trim() ? { serving_unit: input.servingUnit.trim() } : {}),
      ...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
    };

    const { data } = await this.requestJson("/api/food-entries", SparkyFoodEntryResponseSchema, {
      method: "POST",
      body,
    });

    return {
      logged: true,
      ...(data.id !== undefined ? { id: String(data.id) } : {}),
      date: data.entry_date ?? entryDate,
      meal_type: data.meal_type ?? input.mealType,
      ...(data.food_name || foodName
        ? { food_name: clipText(data.food_name ?? foodName, 140).text }
        : {}),
      ...(foodId ? { food_id: foodId } : {}),
      ...(input.calories !== undefined ? { calories: input.calories } : {}),
      ...(input.protein !== undefined ? { protein_g: input.protein } : {}),
      ...(input.carbs !== undefined ? { carbs_g: input.carbs } : {}),
      ...(input.fat !== undefined ? { fat_g: input.fat } : {}),
    };
  }
}
