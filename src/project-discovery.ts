export interface PublicProjectSummary {
  id: string;
  title: string;
  description: string;
  categoryId: string;
  categoryName: string;
  budgetType: "fixed" | "range" | "negotiable";
  budgetFixed: number | null;
  budgetMin: number | null;
  budgetMax: number | null;
  currency: string;
  dueAt: string | null;
  publishedAt: string;
}

export interface PublicProjectSearchOptions {
  categoryId?: string;
  searchText?: string;
  limit?: number;
  offset?: number;
}

export interface PublicProjectSearchResult {
  items: PublicProjectSummary[];
  limit: number;
  offset: number;
}

const SAFE_ID = /^[a-zA-Z0-9_-]{8,128}$/;
const MAX_OFFSET = 10_000;

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

/**
 * Read-only public discovery. Only explicitly published/public projects from
 * active, identity-approved employers in active categories are returned.
 * Private fields, employer identity, proposals and attachments are excluded.
 */
export async function listPublicProjects(
  db: D1Database,
  options: PublicProjectSearchOptions = {},
): Promise<PublicProjectSearchResult> {
  const limit = options.limit ?? 10;
  const offset = options.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new Error("invalid_public_project_limit");
  }
  if (!Number.isInteger(offset) || offset < 0 || offset > MAX_OFFSET) {
    throw new Error("invalid_public_project_offset");
  }

  const conditions = [
    "p.status = 'published'",
    "p.visibility_status = 'public'",
    "u.status = 'active'",
    "c.is_active = 1",
    "EXISTS (SELECT 1 FROM identity_verifications v WHERE v.user_id = u.id AND v.status = 'approved')",
  ];
  const values: (string | number)[] = [];

  if (options.categoryId !== undefined) {
    if (!SAFE_ID.test(options.categoryId)) throw new Error("invalid_public_project_category");
    conditions.push("p.category_id = ?");
    values.push(options.categoryId);
  }

  if (options.searchText !== undefined) {
    const searchText = options.searchText.trim();
    if (searchText.length < 2 || searchText.length > 80) {
      throw new Error("invalid_public_project_search_text");
    }
    conditions.push("(p.title LIKE ? ESCAPE '\\\\' OR p.description LIKE ? ESCAPE '\\\\')");
    const pattern = `%${escapeLike(searchText)}%`;
    values.push(pattern, pattern);
  }

  const query = `
    SELECT
      p.id,
      p.title,
      p.description,
      p.category_id AS categoryId,
      c.name AS categoryName,
      p.budget_type AS budgetType,
      p.budget_fixed AS budgetFixed,
      p.budget_min AS budgetMin,
      p.budget_max AS budgetMax,
      p.currency,
      p.due_at AS dueAt,
      p.published_at AS publishedAt
    FROM projects p
    JOIN users u ON u.id = p.employer_user_id
    JOIN categories c ON c.id = p.category_id
    WHERE ${conditions.join(" AND ")}
    ORDER BY julianday(p.published_at) DESC, p.id DESC
    LIMIT ? OFFSET ?
  `;

  const result = await db.prepare(query).bind(...values, limit, offset).all<PublicProjectSummary>();
  if (!result.success) throw new Error("public_project_discovery_storage_error");
  return { items: result.results ?? [], limit, offset };
}
