'use strict';
// heap.js - binary min-heap (cost, node) shared by the planner; Core/Heap.lua mirrors the comparisons.
class Heap {
  constructor() { this.c = []; this.n = []; }
  get size() { return this.c.length; }
  push(cost, node) {
    const c = this.c, n = this.n;
    let i = c.length; c.push(cost); n.push(node);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (c[p] <= cost) break;
      c[i] = c[p]; n[i] = n[p]; i = p;
    }
    c[i] = cost; n[i] = node;
  }
  pop() {
    const c = this.c, n = this.n;
    const rc = c[0], rn = n[0];
    const lc = c.pop(), ln = n.pop();
    const size = c.length;
    if (size > 0) {
      let i = 0;
      for (;;) {
        let ch = 2 * i + 1;
        if (ch >= size) break;
        if (ch + 1 < size && c[ch + 1] < c[ch]) ch++;
        if (c[ch] >= lc) break;
        c[i] = c[ch]; n[i] = n[ch]; i = ch;
      }
      c[i] = lc; n[i] = ln;
    }
    return [rc, rn];
  }
}

module.exports = { Heap };
