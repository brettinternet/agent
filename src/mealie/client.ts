import { z } from "zod";
import { validateIntegrationHttpUrl } from "../integrations/helpers.ts";
import { fetchBounded, readBoundedBody } from "../integrations/http.ts";
import { formatUntrustedOutput } from "../integrations/output.ts";
import type { MealieConfig } from "./integration.ts";

export type MealieFetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface MealieClientOptions {
  fetchImpl?: MealieFetchFn;
  env?: Record<string, string | undefined>;
  now?: () => number;
}

export const MEALIE_ENTRY_TYPES = ["breakfast", "lunch", "dinner", "side"] as const;
export type MealieEntryType = (typeof MEALIE_ENTRY_TYPES)[number];

const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_MEALPLAN_SPAN_DAYS = 31;
const MAX_SEARCH_LIMIT = 25;
const MAX_MEALPLAN_LIMIT = 50;
const MAX_SHOPPING_LIST_LIMIT = 50;
const MAX_SHOPPING_ITEM_LIMIT = 100;
const MAX_INGREDIENTS = 100;
const MAX_INSTRUCTIONS = 60;
const MAX_NOTES = 20;

const SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const NamedEntitySchema = z
  .object({
    id: z.string().nullable().optional(),
    name: z.string().nullable().optional(),
    slug: z.string().nullable().optional(),
  })
  .passthrough();

const MealieRecipeSummaryApiSchema = z
  .object({
    id: z.string().min(1),
    slug: z.string().min(1),
    name: z.string().nullable().optional(),
    description: z.string().nullable().optional(),
    recipeYield: z.string().nullable().optional(),
    totalTime: z.string().nullable().optional(),
    prepTime: z.string().nullable().optional(),
    performTime: z.string().nullable().optional(),
    rating: z.number().nullable().optional(),
    tags: z.array(NamedEntitySchema).nullable().optional(),
    recipeCategory: z.array(NamedEntitySchema).nullable().optional(),
  })
  .passthrough();

const MealieRecipeListApiSchema = z
  .object({
    items: z.array(MealieRecipeSummaryApiSchema),
    total: z.number().int().nonnegative().optional(),
    page: z.number().int().positive().optional(),
    per_page: z.number().int().positive().optional(),
  })
  .passthrough();

const MealieIngredientApiSchema = z
  .object({
    quantity: z.number().nullable().optional(),
    unit: z.union([NamedEntitySchema, z.string()]).nullable().optional(),
    food: z.union([NamedEntitySchema, z.string()]).nullable().optional(),
    note: z.string().nullable().optional(),
    display: z.string().nullable().optional(),
    title: z.string().nullable().optional(),
  })
  .passthrough();

const MealieInstructionApiSchema = z
  .object({
    title: z.string().nullable().optional(),
    text: z.string().nullable().optional(),
  })
  .passthrough();

const MealieNoteApiSchema = z
  .object({
    title: z.string().nullable().optional(),
    text: z.string().nullable().optional(),
  })
  .passthrough();

const MealieRecipeDetailApiSchema = MealieRecipeSummaryApiSchema.extend({
  recipeIngredient: z.array(MealieIngredientApiSchema).nullable().optional(),
  recipeInstructions: z.array(MealieInstructionApiSchema).nullable().optional(),
  notes: z.array(MealieNoteApiSchema).nullable().optional(),
});

const MealieMealPlanItemApiSchema = z
  .object({
    id: z.union([z.number().int(), z.string().min(1)]),
    date: z.string().min(1),
    entryType: z.string().min(1),
    title: z.string().nullable().optional(),
    text: z.string().nullable().optional(),
    recipeId: z.string().nullable().optional(),
    recipe: MealieRecipeSummaryApiSchema.nullable().optional(),
  })
  .passthrough();

const MealieMealPlanListApiSchema = z
  .object({
    items: z.array(MealieMealPlanItemApiSchema),
    total: z.number().int().nonnegative().optional(),
  })
  .passthrough();

const MealieShoppingItemApiSchema = z
  .object({
    id: z.string().min(1),
    note: z.string().nullable().optional(),
    display: z.string().nullable().optional(),
    quantity: z.number().nullable().optional(),
    checked: z.boolean().optional(),
    unit: z.union([NamedEntitySchema, z.string()]).nullable().optional(),
    food: z.union([NamedEntitySchema, z.string()]).nullable().optional(),
    label: z.union([NamedEntitySchema, z.string()]).nullable().optional(),
  })
  .passthrough();

const MealieShoppingListSummaryApiSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().nullable().optional(),
    listItems: z.array(MealieShoppingItemApiSchema).nullable().optional(),
  })
  .passthrough();

const MealieShoppingListListApiSchema = z
  .object({
    items: z.array(MealieShoppingListSummaryApiSchema),
    total: z.number().int().nonnegative().optional(),
  })
  .passthrough();

const MealieShoppingItemCreateApiSchema = z.union([
  z
    .object({
      createdItems: z.array(MealieShoppingItemApiSchema),
    })
    .passthrough(),
  MealieShoppingItemApiSchema,
]);

export function assertValidSlug(slug: string): string {
  const trimmed = slug.trim();
  if (!SLUG_RE.test(trimmed)) {
    throw new Error(
      "Invalid Mealie recipe slug: expected 1-128 alphanumeric, hyphen, or underscore characters",
    );
  }
  return trimmed;
}

export function assertValidId(id: string, label: string): string {
  const trimmed = id.trim();
  if (!ID_RE.test(trimmed)) {
    throw new Error(
      `Invalid Mealie ${label}: expected 1-128 alphanumeric, hyphen, or underscore characters`,
    );
  }
  return trimmed;
}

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

function formatUtcDate(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function resolveDateRange(
  startDate: string | undefined,
  endDate: string | undefined,
  nowMs: number,
): { startDate: string; endDate: string } {
  const resolvedStart = startDate ? assertValidDate(startDate, "start_date") : formatUtcDate(nowMs);
  const startMs = Date.parse(`${resolvedStart}T00:00:00Z`);
  const resolvedEnd = endDate
    ? assertValidDate(endDate, "end_date")
    : formatUtcDate(startMs + 7 * 86_400_000);
  const endMs = Date.parse(`${resolvedEnd}T00:00:00Z`);
  if (endMs < startMs) {
    throw new Error("end_date must be on or after start_date");
  }
  const spanDays = Math.round((endMs - startMs) / 86_400_000);
  if (spanDays > MAX_MEALPLAN_SPAN_DAYS) {
    throw new Error(`Date range cannot exceed ${MAX_MEALPLAN_SPAN_DAYS} days`);
  }
  return { startDate: resolvedStart, endDate: resolvedEnd };
}

function clipText(
  value: string | null | undefined,
  maxChars: number,
): { text: string; clipped: boolean } {
  const normalized = (value ?? "").replace(/\r\n/g, "\n").trim();
  if (normalized.length <= maxChars) return { text: normalized, clipped: false };
  return { text: `${normalized.slice(0, Math.max(1, maxChars - 1))}…`, clipped: true };
}

function extractEntityName(
  value: z.infer<typeof NamedEntitySchema> | string | null | undefined,
): string | null {
  if (!value) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  const trimmed = (value.name ?? value.slug ?? "").trim();
  return trimmed.length > 0 ? trimmed : null;
}

function extractEntityNames(
  values: ReadonlyArray<z.infer<typeof NamedEntitySchema>> | null | undefined,
  maxItems = 12,
): string[] {
  if (!values) return [];
  const names: string[] = [];
  for (const item of values) {
    const name = extractEntityName(item);
    if (name) names.push(clipText(name, 64).text);
    if (names.length >= maxItems) break;
  }
  return names;
}

/**
 * Formats a Mealie payload inside an untrusted `<external_data>` envelope while
 * strictly enforcing `maxChars` total output length and preventing XML tag breakout.
 */
export function formatUntrustedMealieOutput(
  kind: string,
  payload: Record<string, unknown>,
  maxChars: number,
): string {
  const fallbackFields: Record<string, unknown> = {};
  if (typeof payload.id === "string") fallbackFields.id = payload.id;
  if (typeof payload.slug === "string") fallbackFields.slug = payload.slug;
  if (typeof payload.name === "string") fallbackFields.name = clipText(payload.name, 120).text;
  return formatUntrustedOutput("mealie", kind, payload, {
    maxChars,
    sourceLabel: "Mealie",
    trimmableKeys: ["instructions", "notes", "items", "ingredients", "entries", "recipes", "lists"],
    fallbackFields,
  });
}

export class MealieClient {
  private readonly config: MealieConfig;
  private readonly fetchImpl: MealieFetchFn;
  private readonly env: Record<string, string | undefined>;
  private readonly now: () => number;

  constructor(config: MealieConfig, options: MealieClientOptions = {}) {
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
        "Mealie base_url is not configured (set mealie.base_url in agent.local.yaml or MEALIE_BASE_URL)",
      );
    }
    const err = validateIntegrationHttpUrl(
      raw,
      this.config.allow_insecure_local,
      "Mealie base_url",
    );
    if (err) {
      throw new Error(err);
    }
    return raw.replace(/\/+$/, "");
  }

  private resolveToken(): string {
    const token = (this.env[this.config.token_env] ?? "").trim();
    if (!token) {
      throw new Error(
        `Mealie API token is not configured: set ${this.config.token_env} in .env.local (managed by Varlock)`,
      );
    }
    return token;
  }

  private async requestJson<T>(
    path: string,
    schema: z.ZodType<T>,
    options: {
      method?: "GET" | "POST" | "DELETE";
      body?: Record<string, unknown>;
      allowEmpty?: boolean;
    } = {},
  ): Promise<T> {
    const baseUrl = this.resolveBaseUrl();
    const token = this.resolveToken();
    const method = options.method ?? "GET";
    const url = `${baseUrl}${path}`;

    const response = await fetchBounded(url, {
      method,
      redirect: "manual",
      timeoutMs: this.config.timeout_ms,
      fetchImpl: this.fetchImpl,
      label: "Mealie",
      secrets: [token],
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "User-Agent": "personal-agent-mealie/1.0",
        ...(options.body ? { "Content-Type": "application/json" } : {}),
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    });

    if (response.status >= 300 && response.status < 400) {
      throw new Error(
        `Mealie request refused redirect (HTTP ${response.status}); configure the canonical mealie.base_url`,
      );
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error(
        `Mealie authentication failed (HTTP ${response.status}): verify ${this.config.token_env}`,
      );
    }
    if (response.status === 404) {
      throw new Error("Mealie resource not found (HTTP 404)");
    }
    if (response.status === 422) {
      throw new Error("Mealie rejected request parameters (HTTP 422)");
    }
    if (response.status === 429) {
      throw new Error("Mealie rate limit exceeded (HTTP 429)");
    }
    if (!response.ok) {
      throw new Error(`Mealie API request failed (HTTP ${response.status})`);
    }

    const { text, exceeded } = await readBoundedBody(response, MAX_RESPONSE_BYTES);
    if (exceeded) {
      throw new Error(
        `Mealie API response exceeded maximum size (${MAX_RESPONSE_BYTES} bytes); narrow your query`,
      );
    }

    if (options.allowEmpty && text.trim() === "") {
      return undefined as T;
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(text);
    } catch {
      throw new Error("Mealie API returned invalid JSON");
    }

    const parsed = schema.safeParse(rawJson);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const pathStr = issue?.path.length ? issue.path.join(".") : "root";
      throw new Error(
        `Mealie API response failed schema validation at ${pathStr}: ${issue?.message ?? "invalid shape"}`,
      );
    }

    return parsed.data;
  }

  async searchRecipes(input: {
    query?: string;
    categories?: readonly string[];
    tags?: readonly string[];
    limit?: number;
  }): Promise<Record<string, unknown>> {
    const limit = Math.min(Math.max(input.limit ?? 10, 1), MAX_SEARCH_LIMIT);
    const params = new URLSearchParams({
      page: "1",
      perPage: String(limit),
    });
    const query = input.query?.trim();
    if (query) params.set("search", query);
    for (const cat of (input.categories ?? []).slice(0, 8)) {
      const trimmed = cat.trim();
      if (trimmed) params.append("categories", trimmed);
    }
    for (const tag of (input.tags ?? []).slice(0, 8)) {
      const trimmed = tag.trim();
      if (trimmed) params.append("tags", trimmed);
    }

    const data = await this.requestJson(
      `/api/recipes?${params.toString()}`,
      MealieRecipeListApiSchema,
    );
    let truncated = (data.total ?? data.items.length) > limit || data.items.length > limit;

    const recipes = data.items.slice(0, limit).map((item) => {
      const name = clipText(item.name || item.slug, 140);
      const description = clipText(item.description, 280);
      if (name.clipped || description.clipped) truncated = true;
      return {
        id: item.id,
        slug: item.slug,
        name: name.text,
        ...(description.text ? { description: description.text } : {}),
        ...(item.recipeYield?.trim() ? { yield: clipText(item.recipeYield, 64).text } : {}),
        ...(item.totalTime?.trim() ? { total_time: clipText(item.totalTime, 48).text } : {}),
        ...(item.prepTime?.trim() ? { prep_time: clipText(item.prepTime, 48).text } : {}),
        ...(item.performTime?.trim() ? { cook_time: clipText(item.performTime, 48).text } : {}),
        ...(typeof item.rating === "number" ? { rating: item.rating } : {}),
        categories: extractEntityNames(item.recipeCategory, 8),
        tags: extractEntityNames(item.tags, 8),
      };
    });

    return {
      total: data.total ?? recipes.length,
      count: recipes.length,
      truncated,
      recipes,
    };
  }

  async getRecipe(input: {
    slug: string;
    includeInstructions?: boolean;
  }): Promise<Record<string, unknown>> {
    const slug = assertValidSlug(input.slug);
    const includeInstructions = input.includeInstructions ?? true;
    const data = await this.requestJson(
      `/api/recipes/${encodeURIComponent(slug)}`,
      MealieRecipeDetailApiSchema,
    );

    let truncated = false;
    const name = clipText(data.name || data.slug, 160);
    const description = clipText(data.description, 600);
    if (name.clipped || description.clipped) truncated = true;

    const rawIngredients = data.recipeIngredient ?? [];
    if (rawIngredients.length > MAX_INGREDIENTS) truncated = true;
    const ingredients = rawIngredients.slice(0, MAX_INGREDIENTS).map((ing) => {
      const unit = extractEntityName(ing.unit);
      const food = extractEntityName(ing.food);
      const note = clipText(ing.note, 180);
      const display = clipText(
        ing.display ||
          [
            ing.quantity !== null && ing.quantity !== undefined ? String(ing.quantity) : "",
            unit,
            food,
            note.text,
          ]
            .filter(Boolean)
            .join(" "),
        220,
      );
      const title = clipText(ing.title, 100);
      if (note.clipped || display.clipped || title.clipped) truncated = true;
      return {
        display: display.text,
        ...(typeof ing.quantity === "number" ? { quantity: ing.quantity } : {}),
        ...(unit ? { unit: clipText(unit, 48).text } : {}),
        ...(food ? { food: clipText(food, 96).text } : {}),
        ...(note.text ? { note: note.text } : {}),
        ...(title.text ? { section: title.text } : {}),
      };
    });

    const rawInstructions = includeInstructions ? (data.recipeInstructions ?? []) : [];
    if (rawInstructions.length > MAX_INSTRUCTIONS) truncated = true;
    const instructions = rawInstructions.slice(0, MAX_INSTRUCTIONS).map((step, index) => {
      const title = clipText(step.title, 100);
      const text = clipText(step.text, 500);
      if (title.clipped || text.clipped) truncated = true;
      return {
        step: index + 1,
        ...(title.text ? { title: title.text } : {}),
        text: text.text,
      };
    });

    const rawNotes = data.notes ?? [];
    if (rawNotes.length > MAX_NOTES) truncated = true;
    const notes = rawNotes.slice(0, MAX_NOTES).map((n) => {
      const title = clipText(n.title, 100);
      const text = clipText(n.text, 400);
      if (title.clipped || text.clipped) truncated = true;
      return {
        ...(title.text ? { title: title.text } : {}),
        text: text.text,
      };
    });

    return {
      id: data.id,
      slug: data.slug,
      name: name.text,
      ...(description.text ? { description: description.text } : {}),
      ...(data.recipeYield?.trim() ? { yield: clipText(data.recipeYield, 64).text } : {}),
      ...(data.totalTime?.trim() ? { total_time: clipText(data.totalTime, 48).text } : {}),
      ...(data.prepTime?.trim() ? { prep_time: clipText(data.prepTime, 48).text } : {}),
      ...(data.performTime?.trim() ? { cook_time: clipText(data.performTime, 48).text } : {}),
      ...(typeof data.rating === "number" ? { rating: data.rating } : {}),
      categories: extractEntityNames(data.recipeCategory, 10),
      tags: extractEntityNames(data.tags, 10),
      ingredient_count: rawIngredients.length,
      ingredients,
      ...(includeInstructions ? { instructions } : {}),
      ...(notes.length > 0 ? { notes } : {}),
      truncated,
    };
  }

  async listMealPlans(input: {
    startDate?: string;
    endDate?: string;
    limit?: number;
  }): Promise<Record<string, unknown>> {
    const { startDate, endDate } = resolveDateRange(input.startDate, input.endDate, this.now());
    const limit = Math.min(Math.max(input.limit ?? 30, 1), MAX_MEALPLAN_LIMIT);
    const params = new URLSearchParams({
      start_date: startDate,
      end_date: endDate,
      page: "1",
      perPage: String(limit),
    });

    const data = await this.requestJson(
      `/api/households/mealplans?${params.toString()}`,
      MealieMealPlanListApiSchema,
    );
    let truncated = (data.total ?? data.items.length) > limit || data.items.length > limit;

    const entries = data.items.slice(0, limit).map((item) => {
      const title = clipText(item.title, 140);
      const text = clipText(item.text, 280);
      const recipeName = item.recipe ? clipText(item.recipe.name || item.recipe.slug, 140) : null;
      if (title.clipped || text.clipped || recipeName?.clipped) truncated = true;
      return {
        id: String(item.id),
        date: item.date,
        entry_type: item.entryType,
        ...(title.text ? { title: title.text } : {}),
        ...(text.text ? { text: text.text } : {}),
        ...(item.recipe
          ? {
              recipe: {
                id: item.recipe.id,
                slug: item.recipe.slug,
                name: recipeName?.text ?? item.recipe.slug,
              },
            }
          : item.recipeId
            ? { recipe_id: item.recipeId }
            : {}),
      };
    });

    return {
      start_date: startDate,
      end_date: endDate,
      total: data.total ?? entries.length,
      count: entries.length,
      truncated,
      entries,
    };
  }

  async listShoppingLists(input: { limit?: number } = {}): Promise<Record<string, unknown>> {
    const limit = Math.min(Math.max(input.limit ?? 20, 1), MAX_SHOPPING_LIST_LIMIT);
    const params = new URLSearchParams({
      page: "1",
      perPage: String(limit),
    });
    const data = await this.requestJson(
      `/api/households/shopping/lists?${params.toString()}`,
      MealieShoppingListListApiSchema,
    );
    let truncated = (data.total ?? data.items.length) > limit || data.items.length > limit;

    const lists = data.items.slice(0, limit).map((list) => {
      const name = clipText(list.name || list.id, 120);
      if (name.clipped) truncated = true;
      const listItems = list.listItems ?? [];
      const uncheckedCount = listItems.filter((item) => !item.checked).length;
      return {
        id: list.id,
        name: name.text,
        item_count: listItems.length,
        unchecked_count: uncheckedCount,
      };
    });

    return {
      total: data.total ?? lists.length,
      count: lists.length,
      truncated,
      lists,
    };
  }

  async getShoppingList(input: {
    listId: string;
    includeChecked?: boolean;
    limit?: number;
  }): Promise<Record<string, unknown>> {
    const listId = assertValidId(input.listId, "shopping list ID");
    const includeChecked = input.includeChecked ?? false;
    const limit = Math.min(Math.max(input.limit ?? 50, 1), MAX_SHOPPING_ITEM_LIMIT);

    const data = await this.requestJson(
      `/api/households/shopping/lists/${encodeURIComponent(listId)}`,
      MealieShoppingListSummaryApiSchema,
    );
    const allItems = data.listItems ?? [];
    const filtered = includeChecked ? allItems : allItems.filter((item) => !item.checked);
    let truncated = filtered.length > limit;

    const name = clipText(data.name || data.id, 120);
    if (name.clipped) truncated = true;

    const items = filtered.slice(0, limit).map((item) => {
      const unit = extractEntityName(item.unit);
      const food = extractEntityName(item.food);
      const label = extractEntityName(item.label);
      const note = clipText(item.note, 180);
      const display = clipText(
        item.display ||
          [
            item.quantity !== null && item.quantity !== undefined ? String(item.quantity) : "",
            unit,
            food,
            note.text,
          ]
            .filter(Boolean)
            .join(" "),
        220,
      );
      if (note.clipped || display.clipped) truncated = true;
      return {
        id: item.id,
        display: display.text,
        checked: Boolean(item.checked),
        ...(typeof item.quantity === "number" ? { quantity: item.quantity } : {}),
        ...(unit ? { unit: clipText(unit, 48).text } : {}),
        ...(food ? { food: clipText(food, 96).text } : {}),
        ...(note.text ? { note: note.text } : {}),
        ...(label ? { label: clipText(label, 64).text } : {}),
      };
    });

    return {
      id: data.id,
      name: name.text,
      total_items: allItems.length,
      unchecked_items: allItems.filter((item) => !item.checked).length,
      returned_items: items.length,
      include_checked: includeChecked,
      truncated,
      items,
    };
  }

  async addMealPlan(input: {
    date: string;
    entryType: MealieEntryType;
    recipeId?: string;
    title?: string;
    text?: string;
  }): Promise<Record<string, unknown>> {
    const date = assertValidDate(input.date, "date");
    const recipeId = input.recipeId ? assertValidId(input.recipeId, "recipe ID") : undefined;
    const title = input.title?.trim() || undefined;
    const text = input.text?.trim() || undefined;
    if (!recipeId && !title) {
      throw new Error("Provide either recipe_id or title when adding a Mealie meal plan entry");
    }

    const created = await this.requestJson(
      "/api/households/mealplans",
      MealieMealPlanItemApiSchema,
      {
        method: "POST",
        body: {
          date,
          entryType: input.entryType,
          ...(recipeId ? { recipeId } : {}),
          ...(title ? { title } : {}),
          ...(text ? { text } : {}),
        },
      },
    );

    return {
      created: true,
      id: String(created.id),
      date: created.date,
      entry_type: created.entryType,
      ...(created.title ? { title: clipText(created.title, 140).text } : {}),
      ...(created.recipeId ? { recipe_id: created.recipeId } : {}),
    };
  }

  async addShoppingItem(input: {
    listId: string;
    note: string;
    quantity?: number;
  }): Promise<Record<string, unknown>> {
    const listId = assertValidId(input.listId, "shopping list ID");
    const note = input.note.trim();
    if (!note) {
      throw new Error("Shopping list item note must not be empty");
    }

    const created = await this.requestJson(
      "/api/households/shopping/items",
      MealieShoppingItemCreateApiSchema,
      {
        method: "POST",
        body: {
          shoppingListId: listId,
          note,
          checked: false,
          ...(input.quantity !== undefined ? { quantity: input.quantity } : {}),
        },
      },
    );

    const item =
      "createdItems" in created && Array.isArray(created.createdItems)
        ? created.createdItems[0]
        : (created as z.infer<typeof MealieShoppingItemApiSchema>);
    return {
      created: true,
      list_id: listId,
      ...(item?.id ? { id: item.id } : {}),
      note: clipText(item?.display || item?.note || note, 200).text,
      ...(typeof (item?.quantity ?? input.quantity) === "number"
        ? { quantity: item?.quantity ?? input.quantity }
        : {}),
    };
  }

  async importRecipeFromUrl(input: {
    url: string;
    includeTags?: boolean;
  }): Promise<Record<string, unknown>> {
    const raw = input.url.trim();
    if (!raw || raw.length > 2048) {
      throw new Error("Invalid recipe URL: expected 1..2048 characters");
    }
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error("Invalid recipe URL: must be a valid http:// or https:// URL");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("Invalid recipe URL: only http:// and https:// schemes are allowed");
    }
    if (parsed.username || parsed.password) {
      throw new Error("Invalid recipe URL: embedded credentials are not allowed");
    }

    const slugOrObj = await this.requestJson(
      "/api/recipes/create/url",
      z.union([z.string(), z.object({ slug: z.string() }).passthrough()]),
      {
        method: "POST",
        body: {
          url: parsed.toString(),
          includeTags: input.includeTags ?? false,
        },
      },
    );

    const slug = typeof slugOrObj === "string" ? slugOrObj : slugOrObj.slug;
    return {
      imported: true,
      slug: clipText(slug, 160).text,
      url: parsed.toString(),
    };
  }

  async deleteMealPlan(input: { mealplanId: string }): Promise<Record<string, unknown>> {
    const id = assertValidId(input.mealplanId, "meal plan ID");
    await this.requestJson(`/api/households/mealplans/${encodeURIComponent(id)}`, z.unknown(), {
      method: "DELETE",
      allowEmpty: true,
    });
    return {
      deleted: true,
      id,
    };
  }
}
