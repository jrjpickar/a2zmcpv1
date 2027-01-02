// Keeps floating city labels readable. A box is { x, y, w, h } with x at its centre and y at its bottom edge (screen
// pixels). Boxes are placed in the order given: a later one moves up past what it overlaps, or down when it hits a
// fixed control or the top edge.
const GAP = 4;
export function declutter(boxes, obstacles = []) {
  const taken = obstacles.map(o => ({ left: o.left, right: o.right, top: o.top, bottom: o.bottom, fixed: true }));
  return boxes.map(({ x, y, w, h }) => {
    const left = x - w / 2, right = x + w / 2;
    let bottom = y, down = false;
    for (let tries = 0; tries < 24; tries++) {
      const hit = taken.find(t => left < t.right && right > t.left && bottom - h < t.bottom && bottom > t.top);
      if (!hit) break;
      down ||= Boolean(hit.fixed) || hit.top - GAP - h < 0;
      bottom = down ? hit.bottom + GAP + h : hit.top - GAP;
    }
    taken.push({ left, right, top: bottom - h, bottom });
    return { x, y: bottom };
  });
}
