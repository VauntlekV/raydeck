const EDGE_NODE_ORDER_STORAGE_KEY = "raydeck-edge-node-order";
const EXIT_ORDER_STORAGE_KEY = "raydeck-exit-card-order";

function loadStoredOrder(storageKey: string): string[] {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const result: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const id = item.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      result.push(id);
    }
    return result;
  } catch {
    return [];
  }
}

function saveStoredOrder(storageKey: string, ids: string[]): void {
  try {
    localStorage.setItem(storageKey, JSON.stringify(ids));
  } catch {
    // Ignore storage quota or private mode restrictions.
  }
}

export function loadEdgeNodeOrder(): string[] {
  return loadStoredOrder(EDGE_NODE_ORDER_STORAGE_KEY);
}

export function saveEdgeNodeOrder(ids: string[]): void {
  saveStoredOrder(EDGE_NODE_ORDER_STORAGE_KEY, ids);
}

export function loadExitOrder(): string[] {
  return loadStoredOrder(EXIT_ORDER_STORAGE_KEY);
}

export function saveExitOrder(ids: string[]): void {
  saveStoredOrder(EXIT_ORDER_STORAGE_KEY, ids);
}

export function isPointerStillInside(
  container: HTMLElement,
  relatedTarget: EventTarget | null,
  clientX: number,
  clientY: number,
): boolean {
  if (relatedTarget instanceof Node && container.contains(relatedTarget)) {
    return true;
  }
  if (clientX === 0 && clientY === 0) return false;
  const rect = container.getBoundingClientRect();
  return (
    clientX > rect.left &&
    clientX < rect.right &&
    clientY > rect.top &&
    clientY < rect.bottom
  );
}

export function sortNodesByOrder<T extends { id: string }>(
  nodes: readonly T[],
  savedOrder: readonly string[],
): T[] {
  if (savedOrder.length === 0 || nodes.length <= 1) {
    return [...nodes];
  }
  const rank = new Map<string, number>();
  savedOrder.forEach((id, idx) => {
    if (!rank.has(id)) rank.set(id, idx);
  });
  return [...nodes].sort((a, b) => {
    const ra = rank.get(a.id);
    const rb = rank.get(b.id);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return 0;
  });
}

export function reorderNodeIds(
  currentIds: readonly string[],
  fromId: string,
  toId: string,
): string[] | null {
  if (!fromId || !toId || fromId === toId) return null;
  const fromIdx = currentIds.indexOf(fromId);
  const toIdx = currentIds.indexOf(toId);
  if (fromIdx < 0 || toIdx < 0) return null;
  const next = [...currentIds];
  const [moved] = next.splice(fromIdx, 1);
  next.splice(toIdx, 0, moved);
  return next;
}

/**
 * Reorder within a filtered subset while preserving the exact global slots of
 * all hidden items (so dragging in a filtered view never shifts unseen cards).
 */
export function reorderFilteredIds(
  allIds: readonly string[],
  visibleIds: readonly string[],
  fromId: string,
  toId: string,
): string[] | null {
  const nextVisible = reorderNodeIds(visibleIds, fromId, toId);
  if (!nextVisible) return null;
  const visibleSet = new Set(visibleIds);
  let cursor = 0;
  return allIds.map((id) => (visibleSet.has(id) ? nextVisible[cursor++] : id));
}

export function moveNodeIdByOffset(
  currentIds: readonly string[],
  id: string,
  offset: number,
): string[] | null {
  if (!offset) return null;
  const fromIdx = currentIds.indexOf(id);
  if (fromIdx < 0) return null;
  const toIdx = Math.max(0, Math.min(currentIds.length - 1, fromIdx + offset));
  if (toIdx === fromIdx) return null;
  return reorderNodeIds(currentIds, id, currentIds[toIdx]);
}

export function renameOrderId(
  savedOrder: readonly string[],
  oldId: string,
  newId: string,
): string[] {
  if (!oldId || !newId || oldId === newId) return [...savedOrder];
  const next: string[] = [];
  const seen = new Set<string>();
  for (const id of savedOrder) {
    const mapped = id === oldId ? newId : id;
    if (!seen.has(mapped)) {
      seen.add(mapped);
      next.push(mapped);
    }
  }
  return next;
}
