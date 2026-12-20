import type { Role } from '@blocks/shared';
import type { Client, Db } from './db.js';

type Queryable = Db | Client;

/**
 * A user's role on a page. Walks up the page tree; the closest explicit share
 * wins, and the workspace membership is the fallback at the top.
 * (Notion's data model post describes the same upward walk for permissions.)
 */
export async function roleForPage(db: Queryable, userId: string, pageId: string): Promise<Role | null> {
  const { rows } = await db.query<{ role: Role | null }>(
    /* sql */ `
    WITH RECURSIVE chain AS (
      SELECT id, parent_id, workspace_id, alive, 0 AS depth
        FROM blocks WHERE id = $2 AND type = 'page'
      UNION ALL
      SELECT b.id, b.parent_id, b.workspace_id, b.alive, c.depth + 1
        FROM blocks b JOIN chain c ON b.id = c.parent_id
       WHERE c.depth < 100
    )
    SELECT CASE WHEN bool_and(alive) IS NOT TRUE THEN NULL ELSE COALESCE(
      (SELECT pp.role FROM chain c JOIN page_permissions pp ON pp.page_id = c.id AND pp.user_id = $1
        ORDER BY c.depth LIMIT 1),
      (SELECT wm.role FROM workspace_members wm
        WHERE wm.user_id = $1 AND wm.workspace_id = (SELECT workspace_id FROM chain LIMIT 1))
    ) END AS role
    FROM chain`,
    [userId, pageId],
  );
  return rows[0]?.role ?? null;
}

export interface AccessiblePage {
  id: string;
  parentId: string | null;
  workspaceId: string;
  title: string;
  icon: string | null;
  role: Role;
  updatedAt: string;
}

/** Every live page the user can open, with their role on it. Used for the sidebar and to filter search. */
export async function accessiblePages(db: Queryable, userId: string): Promise<AccessiblePage[]> {
  const { rows } = await db.query<AccessiblePage>(
    /* sql */ `
    WITH RECURSIVE acc AS (
      SELECT b.id, COALESCE(pp.role, wm.role) AS role, 0 AS depth
        FROM blocks b
        LEFT JOIN page_permissions pp ON pp.page_id = b.id AND pp.user_id = $1
        LEFT JOIN workspace_members wm ON wm.workspace_id = b.workspace_id AND wm.user_id = $1
       WHERE b.type = 'page' AND b.alive
         AND (pp.role IS NOT NULL OR (b.parent_id IS NULL AND wm.role IS NOT NULL))
      UNION
      SELECT child.id, COALESCE(pp.role, acc.role), acc.depth + 1
        FROM blocks child
        JOIN acc ON child.parent_id = acc.id
        LEFT JOIN page_permissions pp ON pp.page_id = child.id AND pp.user_id = $1
       WHERE child.type = 'page' AND child.alive AND acc.depth < 100
    )
    SELECT DISTINCT ON (b.id)
           b.id, b.parent_id AS "parentId", b.workspace_id AS "workspaceId",
           COALESCE(b.properties->>'title', '') AS title, b.properties->>'icon' AS icon,
           acc.role, b.updated_at AS "updatedAt"
      FROM acc JOIN blocks b ON b.id = acc.id
     ORDER BY b.id, acc.depth`,
    [userId],
  );
  return rows;
}
