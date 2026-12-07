'use strict';
// heap.js - binary min-heap (cost, node): the one JS heap for the planner (router.js) and the nav tools
// (nav/pack/encode.js, refsearch.js, hub-matrix.js). Core/Heap.lua mirrors the comparisons.
//   push(cost, node); pop() -> [cost, node]; popNode() -> node (no allocation; its cost is left in .lastCost)
class Heap {
  constructor() { this.c = []; this.n = []; this.lastCost = undefined; }
  get size() { return this.c.length; }
  clear() { this.c.length = 0; this.n.length = 0; }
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
    const rn = this.popNode();
    return [this.lastCost, rn];
  }
  popNode() {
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
    this.lastCost = rc;
    return rn;
  }
}

module.exports = { Heap };
