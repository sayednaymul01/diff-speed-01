// Fast Diff — a faster drop-in for makefun-diff 1.0.0.
//
// run(input) returns, for { old, new } two texts, exactly the patch
// makefun-diff returns: one JSON string, a header line
// "makefun-diff/1 old=N new=M hunks=H deleted=D inserted=I" and then
// one hunk after another, each "@ os ol ns nl" and one line per line it
// covers ("=" kept, "-" deleted, "+" inserted; a line that ends its text
// with no newline is written with one and followed by a line "%").
//
// How it works, in three tight passes over line ids (never strings):
//   1. Split both texts into lines (a line keeps its trailing "\n" when
//      it has one) and intern every distinct line to a small integer, so
//      the search below compares ints in typed arrays.
//   2. Trim the common prefix of lines, then the common suffix of what
//      is left, and run Myers's greedy search on the middle: on each
//      diagonal keep the path reaching furthest into the old text, and
//      when a deletion and an insertion reach the same point take the
//      deletion's. The whole trace is kept in one flat Int32Array so the
//      script can be walked back out of it.
//   3. Group the script's change runs into hunks (runs at most 6 kept
//      lines apart share a hunk, with up to 3 kept lines of context on
//      each side) and render the patch.
//
// Nothing is cached between cases: every call starts from scratch.

const KEEP = 0;
const DEL = 1;
const INS = 2;

// Split a text into lines. A line ends after every "\n" (a "\r" is part
// of its line); a last piece with no "\n" is a line too, unless the text
// is empty or ends with "\n".
function splitLines(text) {
  const lines = [];
  let start = 0;
  for (;;) {
    const nl = text.indexOf('\n', start);
    if (nl < 0) break;
    lines.push(text.slice(start, nl + 1));
    start = nl + 1;
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

// Intern the lines of both texts to ids in one shared map, so the same
// line gets the same id on both sides and the search compares ints.
function internLines(oldLines, newLines) {
  const ids = new Map();
  const oldIds = new Int32Array(oldLines.length);
  const newIds = new Int32Array(newLines.length);
  let next = 0;
  for (let i = 0; i < oldLines.length; i++) {
    const line = oldLines[i];
    let id = ids.get(line);
    if (id === undefined) {
      id = next++;
      ids.set(line, id);
    }
    oldIds[i] = id;
  }
  for (let i = 0; i < newLines.length; i++) {
    const line = newLines[i];
    let id = ids.get(line);
    if (id === undefined) {
      id = next++;
      ids.set(line, id);
    }
    newIds[i] = id;
  }
  return { oldIds, newIds };
}

// Myers's greedy search on the middle of two id arrays, with its full
// trace, then the script walked back out of the trace. Returns the ops
// (KEEP/DEL/INS) for a[0..N) against b[0..M), in order.
//
// The trace is one flat Int32Array: V(d, k), the furthest x reached on
// diagonal k after d edits, lives at trace[d*(d+1)/2 + (k+d)/2]. The
// two values the next step needs, V(d-1, k-1) and V(d-1, k+1), sit side
// by side in it, so the inner loop is two reads, one compare and a
// snake walk. A diagonal that cannot be reached at a depth, or a move
// that would step past either text's end, is marked -1 and never used.
function myersOps(a, b, N, M) {
  if (N === 0) {
    const ops = new Array(M);
    for (let i = 0; i < M; i++) ops[i] = INS;
    return ops;
  }
  if (M === 0) {
    const ops = new Array(N);
    for (let i = 0; i < N; i++) ops[i] = DEL;
    return ops;
  }

  // Room for the trace up to depth 5000, doubled whenever it runs out
  // (a depth past that would only come from a far denser case).
  let trace = new Int32Array(12502501);
  const ensureTrace = (d) => {
    const need = ((d * (d + 1)) >> 1) + d + 1;
    if (need <= trace.length) return;
    const bigger = new Int32Array(trace.length * 2);
    bigger.set(trace);
    trace = bigger;
  };

  // Depth 0: the opening snake from (0, 0).
  let x = 0;
  let y = 0;
  while (x < N && y < M && a[x] === b[y]) {
    x++;
    y++;
  }
  trace[0] = x;
  let D = x >= N && y >= M ? 0 : -1;

  // One step of the search on one diagonal, with the full guard logic:
  // a move that would step past either text's end, or start from a
  // diagonal no path reached, is not a move. Returns the x reached, or
  // -1 when the diagonal cannot be reached at this depth.
  const step = (vm, vp, k) => {
    const delOk = vm >= 0 && vm + 1 <= N;
    const insOk = vp >= 0 && vp - k <= M;
    if (!delOk && !insOk) return -1;
    // An insertion only when it reaches strictly further into the old
    // text; when both moves reach the same point, the deletion's.
    return insOk && (!delOk || vm + 1 < vp) ? vp : vm + 1;
  };

  for (let d = 1; D < 0; d++) {
    ensureTrace(d);
    // offset(d-1); V(d-1, k+1) is at trace[p], V(d-1, k-1) at trace[p-1].
    const base = (d * (d - 1)) >> 1;
    // The two edge diagonals take only one move each.
    let xx = step(-1, trace[base], -d);
    let yy = xx < 0 ? -1 : xx + d;
    if (xx >= 0) {
      while (xx < N && yy < M && a[xx] === b[yy]) {
        xx++;
        yy++;
      }
    }
    trace[base + d] = xx;
    if (xx >= N && yy >= M) {
      D = d;
      break;
    }
    // The interior diagonals: both moves are almost always reachable
    // and in bounds, so take the fast path and fall back to the full
    // guard logic only when it is not.
    for (let k = -d + 2, p = base + 1; k <= d - 2; k += 2, p++) {
      const vm = trace[p - 1];
      const vp = trace[p];
      let nx;
      let ny;
      if (vm >= 0 && vp >= 0) {
        nx = vm + 1;
        if (vp > nx) nx = vp;
        ny = nx - k;
        if (nx > N || ny > M) nx = step(vm, vp, k);
      } else {
        nx = step(vm, vp, k);
      }
      if (nx < 0) {
        trace[p + d] = -1;
        continue;
      }
      ny = nx - k;
      while (nx < N && ny < M && a[nx] === b[ny]) {
        nx++;
        ny++;
      }
      trace[p + d] = nx;
      if (nx >= N && ny >= M) {
        D = d;
        break;
      }
    }
    if (D >= 0) break;
    xx = step(trace[base + d - 1], -1, d);
    yy = xx < 0 ? -1 : xx - d;
    if (xx >= 0) {
      while (xx < N && yy < M && a[xx] === b[yy]) {
        xx++;
        yy++;
      }
    }
    trace[base + 2 * d] = xx;
    if (xx >= N && yy >= M) D = d;
  }

  // Walk the script back out of the trace, from (N, M) at depth D.
  const ops = [];
  let bx = N;
  let by = M;
  for (let d = D; d >= 1; d--) {
    const k = bx - by;
    const base = (d * (d - 1)) >> 1;
    const p = base + ((k + d) >> 1);
    let prevK;
    let xStart;
    if (k === -d) {
      prevK = k + 1;
      xStart = trace[p];
    } else if (k === d) {
      prevK = k - 1;
      xStart = trace[p - 1] + 1;
    } else {
      const vm = trace[p - 1];
      const vp = trace[p];
      const delOk = vm >= 0 && vm + 1 <= N;
      const insOk = vp >= 0 && vp - k <= M;
      if (insOk && (!delOk || vm + 1 < vp)) {
        prevK = k + 1;
        xStart = vp;
      } else {
        prevK = k - 1;
        xStart = vm + 1;
      }
    }
    const yStart = xStart - k;
    while (bx > xStart) {
      ops.push(KEEP);
      bx--;
      by--;
    }
    if (prevK === k - 1) {
      ops.push(DEL);
      bx = xStart - 1;
      by = yStart;
    } else {
      ops.push(INS);
      bx = xStart;
      by = yStart - 1;
    }
  }
  while (bx > 0) {
    ops.push(KEEP);
    bx--;
    by--;
  }
  ops.reverse();
  return ops;
}

// Render the patch for the whole texts from the op stream.
//
// A run is a maximal stretch of DEL/INS ops. Runs at most 6 kept lines
// apart share a hunk, with up to 3 kept lines of context on each side;
// inside a run every deletion is listed before every insertion. A line
// that ends its text with no newline is written with one and followed
// by a line "%".
function renderPatch(oldLines, newLines, ops) {
  const N = oldLines.length;
  const M = newLines.length;

  // First, the runs: each with its old/new spans and its ops in order.
  const runs = [];
  let i = 0;
  let j = 0;
  let deleted = 0;
  let inserted = 0;
  for (let t = 0; t < ops.length; ) {
    if (ops[t] === KEEP) {
      i++;
      j++;
      t++;
      continue;
    }
    const run = { o0: i, n0: j, ops: [] };
    while (t < ops.length && ops[t] !== KEEP) {
      run.ops.push(ops[t]);
      if (ops[t] === DEL) {
        deleted++;
        i++;
      } else {
        inserted++;
        j++;
      }
      t++;
    }
    run.o1 = i;
    run.n1 = j;
    runs.push(run);
  }

  const out = [];
  out.push(
    `makefun-diff/1 old=${N} new=${M} hunks=${0} deleted=${deleted} inserted=${inserted}\n`,
  );

  // Group runs into hunks, then render each one.
  let hunks = 0;
  for (let r = 0; r < runs.length; ) {
    // The hunk's runs: keep adding while the next run is at most 6
    // kept lines past the last one's end.
    let last = r;
    while (
      last + 1 < runs.length &&
      runs[last + 1].o0 - runs[last].o1 <= 6
    ) {
      last++;
    }
    const hunkO0 = Math.max(0, runs[r].o0 - 3);
    const hunkO1 = Math.min(N, runs[last].o1 + 3);
    const hunkN0 = Math.max(0, runs[r].n0 - 3);
    const hunkN1 = Math.min(M, runs[last].n1 + 3);
    hunks++;

    out.push(`@ ${hunkO0 + 1} ${hunkO1 - hunkO0} ${hunkN0 + 1} ${hunkN1 - hunkN0}\n`);

    // Walk the hunk's lines: keeps in order, and each run's deletions
    // before its insertions.
    let oi = hunkO0;
    let nj = hunkN0;
    for (let q = r; q <= last; q++) {
      const run = runs[q];
      while (oi < run.o0) {
        out.push('=' + oldLines[oi] + (oldLines[oi].endsWith('\n') || oi !== N - 1 ? '' : '\n%\n'));
        oi++;
        nj++;
      }
      for (let s = 0; s < run.ops.length; s++) {
        if (run.ops[s] !== DEL) continue;
        out.push('-' + oldLines[oi] + (oldLines[oi].endsWith('\n') || oi !== N - 1 ? '' : '\n%\n'));
        oi++;
      }
      for (let s = 0; s < run.ops.length; s++) {
        if (run.ops[s] !== INS) continue;
        out.push('+' + newLines[nj] + (newLines[nj].endsWith('\n') || nj !== M - 1 ? '' : '\n%\n'));
        nj++;
      }
    }
    while (oi < hunkO1) {
      out.push('=' + oldLines[oi] + (oldLines[oi].endsWith('\n') || oi !== N - 1 ? '' : '\n%\n'));
      oi++;
      nj++;
    }
    r = last + 1;
  }

  out[0] = `makefun-diff/1 old=${N} new=${M} hunks=${hunks} deleted=${deleted} inserted=${inserted}\n`;
  return out.join('');
}

export function run(input) {
  const oldLines = splitLines(input.old);
  const newLines = splitLines(input.new);
  const { oldIds, newIds } = internLines(oldLines, newLines);
  const N = oldLines.length;
  const M = newLines.length;

  // Trim the common prefix of lines, then the common suffix of the
  // lines left. The trimmed lines are keeps; only the middle is
  // searched.
  let pre = 0;
  while (pre < N && pre < M && oldIds[pre] === newIds[pre]) pre++;
  let suf = 0;
  while (suf < N - pre && suf < M - pre && oldIds[N - 1 - suf] === newIds[M - 1 - suf]) suf++;

  const midOps = myersOps(
    oldIds.subarray(pre, N - suf),
    newIds.subarray(pre, M - suf),
    N - pre - suf,
    M - pre - suf,
  );

  const ops = new Array(pre + midOps.length + suf);
  for (let i = 0; i < pre; i++) ops[i] = KEEP;
  for (let i = 0; i < midOps.length; i++) ops[pre + i] = midOps[i];
  for (let i = 0; i < suf; i++) ops[pre + midOps.length + i] = KEEP;

  return renderPatch(oldLines, newLines, ops);
}
