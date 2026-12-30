// AI 放大的计算部分：只读数字文件，全部计算用显卡（WebGPU）在这里完成。
// 这个页面单独隔离运行，不联网，也碰不到账号、文件和界面。
const R = (n) => [...Array(n).keys()];
const BT = [[4, 0, -5, 0, 1, 0], [0, -4, -4, 1, 1, 0], [0, 4, -4, -1, 1, 0], [0, -2, -1, 2, 1, 0], [0, 2, -1, -2, 1, 0], [0, 4, 0, -5, 0, 1]];
const AT = [[1, 1, 1, 1, 1, 0], [0, 1, -1, 2, -2, 0], [0, 1, 1, 4, 4, 0], [0, 1, -1, 8, -8, 1]];
const F16 = new Float32Array(65536);
for (let h = 0; h < 65536; h++) {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023;
  F16[h] = e ? s * 2 ** (e - 15) * (1 + m / 1024) : s * 2 ** -14 * (m / 1024);
}

// 两种模式：T 每块边长，PAD 每块四周多算一圈，OV 相邻两块重叠多少再渐变融合
const MODES = {
  fast: { T: 240, PAD: 18, OV: 0, slopes: true, shapes: () => R(18).map((i) => [i ? 64 : 3, i === 17 ? 48 : 64]) },
  fine: {
    T: 256, PAD: 12, OV: 16, slopes: false,
    shapes: () => [[3, 64], ...R(69).flatMap(() => [[64, 32], [96, 32], [128, 32], [160, 32], [192, 64]]), [64, 64], [64, 64], [64, 64], [64, 64], [64, 3]]
  }
};

function parseModel(ab, mode) {
  const v = new DataView(ab), u16 = new Uint16Array(ab, 0, ab.byteLength >> 1), shapes = mode.shapes();
  let p = 0;
  const floats = (n) => { const a = new Float32Array(n); for (let j = 0; j < n; j++, p += 4) a[j] = v.getFloat32(p, true); return a; };
  const layers = shapes.map(([ic, oc], i) => {
    const k = ic * oc * 9;
    if (v.getUint32(p, true) !== 0x01306B47) throw new Error('数字文件不对');
    p += 4;
    const w = new Float32Array(k);
    for (let j = 0, q = p >> 1; j < k; j++) w[j] = F16[u16[q + j]];
    p = (p + 2 * k + 3) & ~3;
    return { ic, oc, w, b: floats(oc), s: mode.slopes && i < shapes.length - 1 ? floats(oc) : null };
  });
  if (p !== ab.byteLength) throw new Error('数字文件有多余内容');
  return layers;
}

async function openGpu() {
  const ad = navigator.gpu && await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!ad || !ad.features.has('subgroups') || (ad.info && ad.info.isFallbackAdapter)) throw new Error('这台电脑的显卡不支持 AI 放大');
  const half = ad.features.has('shader-f16') && typeof Float16Array !== 'undefined';
  const dev = await ad.requestDevice({
    requiredFeatures: half ? ['shader-f16', 'subgroups'] : ['subgroups'],
    requiredLimits: { maxStorageBufferBindingSize: ad.limits.maxStorageBufferBindingSize, maxBufferSize: ad.limits.maxBufferSize }
  });
  return { dev, half, vendor: String((ad.info && ad.info.vendor) || ''), width: Math.max(16, ad.info.subgroupMaxSize || 0) };
}

async function create(name, L, forceFull = false) {
  const { T, PAD } = MODES[name], N = T + 2 * PAD, HP = 4;
  const gpu = await openGpu(), dev = gpu.dev, WX = gpu.width, half = gpu.half && !forceFull;
  const V = half ? 'vec4h' : 'vec4f', MT = half ? 'mat4x4h' : 'mat4x4f', sx = half ? 'h' : 'f', by = half ? 2 : 4, FA = half ? Float16Array : Float32Array, S = GPUBufferUsage;
  let broken = '';
  dev.addEventListener('uncapturederror', (e) => { broken = broken || e.error.message; });
  dev.lost.then((i) => { broken = broken || `显卡中断：${i.message || i.reason}`; });
  dev.pushErrorScope('out-of-memory');
  const lin = (row, f) => row.map((v, i) => v ? `${v < 0 ? '-' : '+'}${Math.abs(v) === 1 ? '' : Math.abs(v) + sx + '*'}${f(i)}` : '').join('').replace(/^\+/, '');
  const mk = (size, usage = S.STORAGE | S.COPY_DST | S.COPY_SRC) => dev.createBuffer({ size, usage });
  const put = (a) => { const q = mk(a.byteLength); dev.queue.writeBuffer(q, 0, a); return q; };
  const passes = [], cache = new Map(), HEAD = '(@builtin(global_invocation_id) g:vec3u)';
  const pass = (code, bufs, x, y, z) => {
    const mod = `${half ? 'enable f16;' : ''}enable subgroups;diagnostic(off,subgroup_uniformity);\n${bufs.map((b, i) => `@group(0) @binding(${i}) var<storage,${b[3] ? 'read_write' : 'read'}> ${b[0]}:array<${b[2] || V}>;`).join('')}\n${code}`;
    let pipe = cache.get(mod);
    if (!pipe) cache.set(mod, pipe = dev.createComputePipeline({ layout: 'auto', compute: { module: dev.createShaderModule({ code: mod }), entryPoint: 'main' } }));
    passes.push({ pipe, x, y, z, bind: dev.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: bufs.map((b, binding) => ({ binding, resource: { buffer: b[1] } })) }) });
  };
  // 一层 3×3 卷积（Winograd 快速算法）。n 图边长；src 里 [from,I) 组通道需要重新变换；stride 是变换后每点的组数
  const conv = (l, n, src, from, stride, F, H, outs, write) => {
    const t = Math.ceil(n / 4), P = t * t, I = Math.ceil(l.ic / 4), O = Math.ceil(l.oc / 4), w = new FA(36 * O * I * 16), h = new Float64Array(18), W = l.w;
    for (let o = 0; o < l.oc; o++) for (let i = 0; i < l.ic; i++) {
      const z = (o * l.ic + i) * 9, e = (((o >> 2) * I + (i >> 2)) * 16) + (i & 3) * 4 + (o & 3), st = O * I * 16;
      for (let x = 0; x < 3; x++) { const a = W[z + x], b = W[z + 3 + x], c = W[z + 6 + x]; h[x] = a / 4; h[3 + x] = -(a + b + c) / 6; h[6 + x] = (b - a - c) / 6; h[9 + x] = a / 24 + b / 12 + c / 6; h[12 + x] = a / 24 - b / 12 + c / 6; h[15 + x] = c; }
      for (let y = 0; y < 6; y++) { const a = h[y * 3], b = h[y * 3 + 1], c = h[y * 3 + 2], q = y * 6 * st + e; w[q] = a / 4; w[q + st] = -(a + b + c) / 6; w[q + 2 * st] = (b - a - c) / 6; w[q + 3 * st] = a / 24 + b / 12 + c / 6; w[q + 4 * st] = a / 24 - b / 12 + c / 6; w[q + 5 * st] = c; }
    }
    pass(`fn rd(c:i32,y:i32,x:i32)->${V}{ if(x<0||y<0||x>=${n}||y>=${n}){return ${V}(0);} return A[(c*${n}+y)*${n}+x]; }
@compute @workgroup_size(8,8,1) fn main${HEAD}{ let x0=i32(g.x); let y0=i32(g.y); if(x0>=${t}||y0>=${t}){return;} let c=i32(g.z)+${from}; let p=y0*${t}+x0; var h:array<${V},36>;
 for(var x=0;x<6;x++){ ${R(6).map((y) => `let a${y}=rd(c,y0*4+${y - 1},x0*4+x-1);`).join('')} ${BT.map((r, y) => `h[${y * 6}+x]=${lin(r, (i) => 'a' + i)};`).join('')} }
 for(var y=0;y<6;y++){ let q=y*6; ${BT.map((r, x) => `D[((q+${x})*${stride}+c)*${P}+p]=${lin(r, (i) => `h[q+${i}]`)};`).join('')} } }`, [['A', src], ['D', F, V, 1]], Math.ceil(t / 8), Math.ceil(t / 8), I - from);
    // 每个工作组只能有一行（第二维必须是 1），否则同组里要用的数字不一样，结果会错
    const q = 4, oq = O % 2 ? 1 : 2;
    pass(`@compute @workgroup_size(${WX},1,1) fn main(@builtin(workgroup_id) g:vec3u,@builtin(local_invocation_id) l:vec3u){ let k=i32(g.z); let o=i32(g.y)*${oq}; if(o>=${O}){return;} let p=i32(g.x)*${WX * q}+i32(l.x); if(p>=${P}){return;}
 ${R(q).map((i) => `let a${i}=k*${stride * P}+min(p+${i * WX},${P - 1});${R(oq).map((e) => `var s${i}_${e}=${V}(0);`).join('')}`).join('')} let wb=subgroupBroadcastFirst((k*${O}+o)*${I});
 for(var c=0;c<${I};c++){ ${R(oq).map((e) => `let w${e}=W[wb+c+${e * I}];`).join('')} ${R(q).map((i) => `{let v=A[a${i}+c*${P}];${R(oq).map((e) => `s${i}_${e}+=w${e}*v;`).join('')}}`).join('')} }
 ${R(q).map((i) => `if(p+${i * WX}<${P}){${R(oq).map((e) => `D[(k*${O}+o+${e})*${P}+p+${i * WX}]=s${i}_${e};`).join('')}}`).join('')} }`, [['A', F], ['W', put(w), MT], ['D', H, V, 1]], Math.ceil(P / (WX * q)), Math.ceil(O / oq), 36);
    const bb = new FA(O * 4);
    bb.set(l.b);
    pass(`@compute @workgroup_size(8,8,1) fn main${HEAD}{ let x0=i32(g.x); let y0=i32(g.y); if(x0>=${t}||y0>=${t}){return;} let o=i32(g.z); let p=y0*${t}+x0; let b=B[o]; var h:array<${V},24>;
 for(var x=0;x<6;x++){ ${R(6).map((y) => `let a${y}=A[((${y * 6}+x)*${O}+o)*${P}+p];`).join('')} ${AT.map((r, y) => `h[${y * 6}+x]=${lin(r, (i) => 'a' + i)};`).join('')} }
 for(var y=0;y<4;y++){ let q=y*6; if(y0*4+y>=${n}){break;} ${AT.map((r, x) => `if(x0*4+${x}<${n}){let s=b+${lin(r, (i) => `h[q+${i}]`)};let d=(o*${n}+y0*4+y)*${n}+x0*4+${x};${write}}`).join('')} } }`, [['A', H], ['B', put(bb)], ...outs], Math.ceil(t / 8), Math.ceil(t / 8), O);
  };
  const act = `select(s*0.2${sx},s,s>=${V}(0))`, sz = (n, c) => n * n * c * 4 * by, wz = (n, c) => 36 * Math.ceil(n / 4) ** 2 * c * 4 * by;
  const E = 2 * T, end = mk(E * E * 4), input = mk(sz(N, 1));

  if (name === 'fast') {
    const pp = [mk(sz(N, 16)), mk(sz(N, 16))], F = mk(wz(N, 16)), H = mk(wz(N, 16));
    let cur = input;
    L.forEach((l, i) => {
      const out = pp[i & 1], I = Math.ceil(l.ic / 4);
      conv(l, N, cur, 0, I, F, H, [['D', out, V, 1], ...(l.s ? [['Z', put(new FA(l.s))]] : [])], l.s ? `D[d]=select(s*Z[o],s,s>=${V}(0));` : 'D[d]=s;');
      cur = out;
    });
    // 拼成 4 倍图，加上原图，再缩到 2 倍（三次插值）
    pass(`fn px(X:i32,Y:i32)->vec3f{ let q=(Y>>2u)*${N}+(X>>2u); let e=(Y&3)*4+(X&3); var r:vec3f; for(var c=0;c<3;c++){ let z=c*16+e; r[c]=f32(A[(z>>2u)*${N * N}+q][z&3])+f32(K[q][c]); } return r; }
@compute @workgroup_size(8,8,1) fn main${HEAD}{ if(g.x>=${E}u||g.y>=${E}u){return;} let X=(i32(g.x)+${2 * PAD})*2-1; let Y=(i32(g.y)+${2 * PAD})*2-1; let k=array<f32,4>(-0.09375,0.59375,0.59375,-0.09375); var s=vec3f(0);
 for(var j=0;j<4;j++){for(var i=0;i<4;i++){s+=k[i]*k[j]*px(X+i,Y+j);}} D[g.y*${E}u+g.x]=pack4x8unorm(vec4f(clamp(s,vec3f(0),vec3f(1)),1)); }`, [['A', cur], ['K', input], ['D', end, 'u32', 1]], Math.ceil(E / 8), Math.ceil(E / 8), 1);
  } else {
    const D = mk(sz(N, 48)), K = mk(sz(N, 16)), Z = mk(sz(N, 16)), F = mk(wz(N, 48)), H = mk(wz(N, 16));
    let q = 0;
    conv(L[q++], N, input, 0, 1, F, H, [['D', D, V, 1], ['K', K, V, 1], ['Z', Z, V, 1]], 'D[d]=s;K[d]=s;Z[d]=s;');
    for (let r = 0; r < 69; r++) {
      for (let c = 0; c < 4; c++) conv(L[q++], N, D, c ? 8 + 8 * c : 0, 48, F, H, [['D', D, V, 1]], `D[d+${(16 + 8 * c) * N * N}]=${act};`);
      if (r % 3 < 2) conv(L[q++], N, D, 40, 48, F, H, [['D', D, V, 1]], `D[d]=D[d]+s*0.2${sx};`);
      else conv(L[q++], N, D, 40, 48, F, H, [['D', D, V, 1], ['K', K, V, 1]], `let r=(D[d]+s*0.2${sx})*0.2${sx}+K[d];D[d]=r;K[d]=r;`);
    }
    conv(L[q++], N, D, 0, 48, F, H, [['K', K, V, 1], ['Z', Z]], 'K[d]=s+Z[d];');
    const up = (src, n, off, dst, m) => pass(`@compute @workgroup_size(8,8,1) fn main${HEAD}{ if(g.x>=${m}u||g.y>=${m}u){return;} D[(g.z*${m}u+g.y)*${m}u+g.x]=A[(g.z*${n}u+g.y/2u+${off}u)*${n}u+g.x/2u+${off}u]; }`, [['A', src], ['D', dst, V, 1]], Math.ceil(m / 8), Math.ceil(m / 8), 16);
    const m2 = 2 * (T + 2 * HP), m4 = 2 * m2, U = mk(sz(m4, 16)), X = mk(sz(m4, 16)), F4 = mk(wz(m4, 16)), H4 = mk(wz(m4, 16));
    up(K, N, PAD - HP, U, m2);
    conv(L[q++], m2, U, 0, 16, F4, H4, [['D', X, V, 1]], `D[d]=${act};`);
    up(X, m2, 0, U, m4);
    conv(L[q++], m4, U, 0, 16, F4, H4, [['D', X, V, 1]], `D[d]=${act};`);
    conv(L[q++], m4, X, 0, 16, F4, H4, [['D', U, V, 1]], `D[d]=${act};`);
    conv(L[q++], m4, U, 0, 16, F4, H4, [['D', X, V, 1]], 'D[d]=s;');
    const o4 = 4 * HP;
    pass(`fn a(y:u32,x:u32)->vec3f{return clamp(vec3f(A[(y+${o4}u)*${m4}u+x+${o4}u].xyz),vec3f(0),vec3f(1));}
@compute @workgroup_size(8,8,1) fn main${HEAD}{ if(g.x>=${E}u||g.y>=${E}u){return;} let x=g.x*2u; let y=g.y*2u; D[g.y*${E}u+g.x]=pack4x8unorm(vec4f((a(y,x)+a(y,x+1u)+a(y+1u,x)+a(y+1u,x+1u))*0.25,1)); }`, [['A', X], ['D', end, 'u32', 1]], Math.ceil(E / 8), Math.ceil(E / 8), 1);
  }

  if (await dev.popErrorScope()) { dev.destroy(); throw new Error('显存不够，用不了这个模式'); }
  // 计算分批交给显卡。强显卡：每批多装点、连着交，因为每交一次、每停下来等一次都要花时间，零碎了大半时间是空等；
  // 弱显卡：每批少装点、手上最多留约半秒的活，电脑才不会卡。快慢按这台电脑实际算一块要多久来定
  const marks = [], reads = [];
  let batch = 15, ahead = 8, lastDone = 0;
  // 把一块交给显卡；交完就返回，结果在 result 里等
  async function start(arr) {
    const t0 = performance.now(), read = reads.pop() || mk(E * E * 4, S.MAP_READ | S.COPY_DST);
    dev.queue.writeBuffer(input, 0, new FA(arr));
    for (let z = 0; z < passes.length;) {
      const e = dev.createCommandEncoder(), p = e.beginComputePass();
      for (const stop = Math.min(z + batch, passes.length); z < stop; z++) { const l = passes[z]; p.setPipeline(l.pipe); p.setBindGroup(0, l.bind); p.dispatchWorkgroups(l.x, l.y, l.z); }
      p.end();
      dev.queue.submit([e.finish()]);
      marks.push(dev.queue.onSubmittedWorkDone());
      while (marks.length > ahead) await marks.shift();
      if (broken) throw new Error(broken);
    }
    const e = dev.createCommandEncoder();
    e.copyBufferToBuffer(end, 0, read, 0, E * E * 4);
    dev.queue.submit([e.finish()]);
    const result = read.mapAsync(GPUMapMode.READ).then(() => {
      const r = new Uint8ClampedArray(read.getMappedRange()).slice(), now = performance.now(), each = (now - Math.max(t0, lastDone)) / passes.length;
      read.unmap();
      reads.push(read);
      lastDone = now;
      if (broken) throw new Error(broken);
      batch = Math.min(240, Math.max(15, Math.round(40 / each))); // 每批约 40 毫秒
      ahead = Math.max(2, Math.ceil(500 / (each * batch)));
      return r;
    });
    result.catch(() => {}); // 前一块先出错时，这一块的错误不用再报
    return { result };
  }
  const tile = async (arr) => (await start(arr)).result;
  return { name, start, tile, N, T, PAD, half, vendor: gpu.vendor, destroy: () => dev.destroy() };
}

const clampTo = (v, m) => v < 0 ? 0 : v > m ? m : v;
function pixels(bmp) {
  const x = new OffscreenCanvas(bmp.width, bmp.height).getContext('2d', { willReadFrequently: true });
  x.drawImage(bmp, 0, 0);
  return x.getImageData(0, 0, bmp.width, bmp.height).data;
}
function cut(s, W, H, tx, ty, up) {
  const N = up.N, a = new Float32Array(N * N * 4);
  for (let y = 0; y < N; y++) {
    const sy = clampTo(ty + y - up.PAD, H - 1) * W;
    for (let x = 0; x < N; x++) { const i = (sy + clampTo(tx + x - up.PAD, W - 1)) * 4, d = (y * N + x) * 4; for (let k = 0; k < 3; k++) a[d + k] = s[i + k] / 255; }
  }
  return a;
}

// 固定的测试小图：渐变加几块色块和细线。每台电脑先算它一遍，和标准答案对得上才开始放大
function testTile(up) {
  const T = up.T, s = new Uint8ClampedArray(T * T * 4);
  for (let y = 0; y < T; y++) for (let x = 0; x < T; x++) {
    const d = (y * T + x) * 4, box = (x >> 5) + (y >> 5) & 1, line = x % 24 === 0 || (x + y) % 40 === 0;
    s[d] = line ? 20 : (x * 255 / T) >> box;
    s[d + 1] = line ? 20 : (y * 255 / T) >> (1 - box);
    s[d + 2] = line ? 20 : ((x * 7 ^ y * 5) & 63) + 96;
    s[d + 3] = 255;
  }
  return cut(s, T, T, 0, 0, up);
}
async function testSample(up) {
  const r = await up.tile(testTile(up)), E = 2 * up.T, out = [];
  for (let y = 9; y < E; y += 32) for (let x = 13; x < E; x += 32) for (let c = 0; c < 3; c++) out.push(r[(y * E + x) * 4 + c]);
  return out;
}
async function selfCheck(up) {
  const got = await testSample(up), want = Uint8Array.from(atob(CHECK[up.name]), (c) => c.charCodeAt(0));
  let sum = 0, max = 0;
  for (let i = 0; i < want.length; i++) { const e = Math.abs(got[i] - want[i]); sum += e; if (!(e <= max)) max = e; }
  const mean = sum / want.length;
  if (got.length !== want.length || !(mean < 2) || !(max < 16)) throw new Error('这台电脑的显卡算出来的结果不对，不能用 AI 放大');
  return { mean, max };
}

async function upscale(up, bmp, onProgress) {
  const W = bmp.width, H = bmp.height, src = pixels(bmp), { T } = up, { OV } = MODES[up.name], ST = T - OV;
  const acc = new Float32Array(4 * W * H * 3), wt = new Float32Array(4 * W * H);
  const starts = (size) => { const a = [0]; while (a.at(-1) + T < size) a.push(a.at(-1) + ST); return a; };
  const xs = starts(W), ys = starts(H), total = xs.length * ys.length;
  // 相邻两块重叠的地方渐变过渡，免得看出接缝
  const ramp = (i, first, last) => Math.min(first ? 1 : (i + 0.5) / (2 * OV), last ? 1 : (2 * T - i - 0.5) / (2 * OV), 1);
  let done = 0;
  const paste = (r, tx, ty) => {
    for (let y = 0; y < 2 * T && 2 * ty + y < 2 * H; y++) {
      const wy = ramp(y, ty === 0, ty + T >= H);
      for (let x = 0; x < 2 * T && 2 * tx + x < 2 * W; x++) {
        const w = wy * ramp(x, tx === 0, tx + T >= W), d = (2 * ty + y) * 2 * W + 2 * tx + x, q = (y * 2 * T + x) * 4;
        wt[d] += w;
        for (let c = 0; c < 3; c++) acc[d * 3 + c] += w * r[q + c];
      }
    }
    onProgress(++done / total);
  };
  // 前一块还在算就把下一块排上，最多同时排 3 块，显卡不用等
  const jobs = [];
  const finish = async () => { const j = jobs.shift(); paste(await j.result, j.tx, j.ty); };
  for (const ty of ys) for (const tx of xs) {
    jobs.push({ tx, ty, ...await up.start(cut(src, W, H, tx, ty, up)) });
    if (jobs.length >= 3) await finish();
  }
  while (jobs.length) await finish();
  const canvas = new OffscreenCanvas(2 * W, 2 * H), ctx = canvas.getContext('2d');
  // 透明底的图：透明部分按普通方法放大
  let alpha = null;
  for (let i = 3; i < src.length; i += 4) if (src[i] < 255) { ctx.imageSmoothingQuality = 'high'; ctx.drawImage(bmp, 0, 0, 2 * W, 2 * H); alpha = ctx.getImageData(0, 0, 2 * W, 2 * H).data; break; }
  const out = new ImageData(2 * W, 2 * H);
  let diff = 0;
  for (let i = 0; i < wt.length; i++) {
    for (let c = 0; c < 3; c++) out.data[i * 4 + c] = acc[i * 3 + c] / wt[i];
    out.data[i * 4 + 3] = alpha ? alpha[i * 4 + 3] : 255;
  }
  // 放大后缩回去应该和原图差不多；差太多说明显卡中途算错了
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) for (let c = 0; c < 3; c++) {
    const a = (2 * y * 2 * W + 2 * x) * 4 + c, b = a + 8 * W;
    diff += Math.abs((out.data[a] + out.data[a + 4] + out.data[b] + out.data[b + 4]) / 4 - src[(y * W + x) * 4 + c]);
  }
  diff /= W * H * 3;
  if (!(diff < 16)) throw new Error('放大出来的图和原图对不上');
  ctx.putImageData(out, 0, 0);
  return { canvas, diff };
}
