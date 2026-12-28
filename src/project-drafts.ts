export type ProjectBudget =
  | { type: "fixed"; fixed: number }
  | { type: "range"; min: number; max: number }
  | { type: "negotiable" };

export interface CreateProjectDraftInput {
  id: string;
  eventId: string;
  employerUserId: string;
  categoryId: string;
  title: string;
  description: string;
  expectedDeliverables?: string | null;
  additionalTerms?: string | null;
  budget: ProjectBudget;
  currency: string;
  dueAt?: string | null;
  now?: string;
}

const SAFE_ID = /^[a-zA-Z0-9_-]{8,128}$/;
const MAX_DESCRIPTION_LENGTH = 10_000;

function normalizedText(value: string, field: string, min: number, max: number): string {
  const result = value.trim();
  if (result.length < min || result.length > max) {
    throw new Error(`invalid_project_${field}`);
  }
  return result;
}

function validateBudget(budget: ProjectBudget): {
  type: "fixed" | "range" | "negotiable";
  fixed: number | null;
  min: number | null;
  max: number | null;
} {
  if (budget.type === "fixed") {
    if (!Number.isSafeInteger(budget.fixed) || budget.fixed <= 0) {
      throw new Error("invalid_project_budget");
    }
    return { type: "fixed", fixed: budget.fixed, min: null, max: null };
  }
  if (budget.type === "range") {
    if (
      !Number.isSafeInteger(budget.min) ||
      !Number.isSafeInteger(budget.max) ||
      budget.min <= 0 ||
      budget.max < budget.min
    ) {
      throw new Error("invalid_project_budget");
    }
    return { type: "range", fixed: null, min: budget.min, max: budget.max };
  }
  if (budget.type === "negotiable") {
    return { type: "negotiable", fixed: null, min: null, max: null };
  }
  throw new Error("invalid_project_budget");
}

/**
 * Creates a private draft and its audit event in one D1 batch.
 * It does not publish the project, notify specialists, or call Telegram.
 */
export async function createProjectDraft(
  db: D1Database,
  input: CreateProjectDraftInput,
): Promise<{ projectId: string; status: "draft" }> {
  if (!SAFE_ID.test(input.id) || !SAFE_ID.test(input.eventId) ||
      !SAFE_ID.test(input.employerUserId) || !SAFE_ID.test(input.categoryId)) {
    throw new Error("invalid_project_reference");
  }

  const title = normalizedText(input.title, "title", 5, 120);
  const description = normalizedText(input.description, "description", 20, MAX_DESCRIPTION_LENGTH);
  const expectedDeliverables = input.expectedDeliverables?.trim() || null;
  const additionalTerms = input.additionalTerms?.trim() || null;
  if ((expectedDeliverables?.length ?? 0) > 5_000 || (additionalTerms?.length ?? 0) > 5_000) {
    throw new Error("invalid_project_optional_text");
  }
  if (!/^[A-Z]{3}$/.test(input.currency)) throw new Error("invalid_project_currency");

  const budget = validateBudget(input.budget);
  const nowValue = input.now ?? new Date().toISOString();
  const parsedNow = Date.parse(nowValue);
  if (!Number.isFinite(parsedNow)) throw new Error("invalid_project_timestamp");
  const now = new Date(parsedNow).toISOString();

  let dueAt: string | null = null;
  if (input.dueAt) {
    const due = Date.parse(input.dueAt);
    if (!Number.isFinite(due) || due <= parsedNow) throw new Error("invalid_project_due_at");
    dueAt = new Date(due).toISOString();
  }

  const insertProject = db.prepare(`
    INSERT INTO projects (
      id, employer_user_id, category_id, title, description,
      expected_deliverables, additional_terms, budget_type,
      budget_fixed, budget_min, budget_max, currency, due_at,
      status, visibility_status, proposals_paused, created_at, updated_at
    )
    SELECT ?, u.id, c.id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
      'draft', 'hidden', 0, ?, ?
    FROM users u
    JOIN user_roles r ON r.user_id = u.id AND r.role = 'employer'
    JOIN identity_verifications v ON v.user_id = u.id AND v.status = 'approved'
    JOIN categories c ON c.id = ? AND c.is_active = 1
    WHERE u.id = ? AND u.status = 'active'
    LIMIT 1
  `).bind(
    input.id, title, description, expectedDeliverables, additionalTerms,
    budget.type, budget.fixed, budget.min, budget.max, input.currency,
    dueAt, now, now, input.categoryId, input.employerUserId,
  );

  const insertEvent = db.prepare(`
    INSERT INTO project_events (
      id, project_id, actor_user_id, event_type, new_value_json, created_at
    )
    SELECT ?, p.id, p.employer_user_id, 'project_draft_created',
      json_object('status', 'draft', 'visibility_status', 'hidden'), ?
    FROM projects p
    WHERE p.id = ? AND p.employer_user_id = ?
  `).bind(input.eventId, now, input.id, input.employerUserId);

  const results = await db.batch([insertProject, insertEvent]);
  if (results[0]?.meta.changes !== 1 || results[1]?.meta.changes !== 1) {
    throw new Error("project_creation_not_authorized_or_conflict");
  }

  return { projectId: input.id, status: "draft" };
}
