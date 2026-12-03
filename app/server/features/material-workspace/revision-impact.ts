import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { assertStructureReadable, canReadStructure, type Subject } from '../workspace/material-visibility';
import { materialDisplayNo } from './material-display';

const MAX_DEPTH = 24;
const MAX_PATH_NODES = 1000;
type Revision = {
  revisionId: number; materialId: number; label: string | null; maturity: string | null;
  status: string; name: string; identityModel: string | null; plmNo: string | null; matCode: string | null;
};
type Edge = Revision & { lineId: number; position: string | null };

const columns = `r.id AS revisionId, r.material_id AS materialId, r.revision_label AS label,
  r.status, r.maturity, r.name_key AS name, m.identity_model AS identityModel,
  m.plm_no AS plmNo, m.mat_code AS matCode`;

function describe(row: Revision) {
  return { id: row.revisionId, code: materialDisplayNo(row), name: row.name,
    label: row.label, maturity: row.maturity, status: row.status };
}

/** Read actual BOM edges in a consistent snapshot. A shared component can occur on
 * several paths; cache its immediate parents, but detect cycles only on the current path. */
export function revisionImpact(db: Db, subject: Subject, materialId: number, revisionId: number) {
  assertStructureReadable(db, subject, materialId, revisionId);
  return db.transaction(() => {
    const root = db.prepare(`SELECT ${columns} FROM md_material_revision r
      JOIN md_material m ON m.id=r.material_id WHERE m.id=? AND r.id=? AND m.deleted_at IS NULL`)
      .get(materialId, revisionId) as Revision | undefined;
    if (!root) throw AppError.notFound('该物料版本不存在');
    const read = db.prepare(`SELECT ${columns}, b.id AS lineId, b.position FROM md_revision_bom_line b
      JOIN md_material_revision r ON r.id=b.parent_revision_id JOIN md_material m ON m.id=r.material_id
      WHERE b.child_revision_id=? AND m.deleted_at IS NULL ORDER BY b.id LIMIT ?`);
    const cache = new Map<number, Edge[]>();
    const nodes = new Map([[root.revisionId, describe(root)]]);
    type Stop = 'top' | 'depth' | 'cycle';
    type Hop = { id: number; lineId: number; position: string | null };
    const paths: { steps: Hop[]; stop: Stop }[] = [];
    let visited = 0;
    let limited = false;
    const walk = (id: number, steps: Hop[]) => {
      let parents = cache.get(id);
      if (!parents) {
        const found = read.all(id, MAX_PATH_NODES + 1) as Edge[];
        if (found.length > MAX_PATH_NODES) limited = true;
        parents = found.slice(0, MAX_PATH_NODES).filter(p => canReadStructure(db, subject, p.materialId));
        cache.set(id, parents);
      }
      if (!parents.length) {
        if (steps.length) paths.push({ steps, stop: 'top' });
        return;
      }
      if (steps.length === MAX_DEPTH) { limited = true; paths.push({ steps, stop: 'depth' }); return; }
      for (const parent of parents) {
        if (visited >= MAX_PATH_NODES) { limited = true; return; }
        visited++;
        const next = [...steps, { id: parent.revisionId, lineId: parent.lineId, position: parent.position }];
        nodes.set(parent.revisionId, describe(parent));
        if (parent.revisionId === revisionId || steps.some(s => s.id === parent.revisionId)) {
          paths.push({ steps: next, stop: 'cycle' });
        } else walk(parent.revisionId, next);
      }
    };
    walk(revisionId, []);
    return { root: root.revisionId, nodes: Object.fromEntries(nodes), paths, limited, maxDepth: MAX_DEPTH, maxNodes: MAX_PATH_NODES };
  })();
}
