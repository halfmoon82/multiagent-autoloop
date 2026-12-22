#!/usr/bin/env node
// 设计稿改动前/改动后对照页生成器
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.gif': 'image/gif',
};

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const DATA_IMAGE = /^data:image\/(?:png|jpeg|webp|svg\+xml|gif);base64,[A-Za-z0-9+/=]+$/;

function resolveSafe(baseDir, p) {
  const root = fs.realpathSync(path.resolve(baseDir));
  const abs = path.resolve(root, p);
  const rel = path.relative(root, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`路径越界: ${p}`);
  const real = fs.realpathSync(abs);
  const realRel = path.relative(root, real);
  if (realRel.startsWith('..') || path.isAbsolute(realRel)) throw new Error(`路径越界: ${p}`);
  return real;
}

function toDataUri(p, baseDir) {
  if (typeof p !== 'string' || p === '') return '';
  if (p.startsWith('data:')) {
    if (!DATA_IMAGE.test(p)) throw new Error('不支持的 data URI 图片格式');
    return p;
  }
  const abs = resolveSafe(baseDir, p);
  const mime = MIME[path.extname(abs).toLowerCase()];
  if (!mime) throw new Error(`不支持的图片类型: ${p}`);
  return `data:${mime};base64,${fs.readFileSync(abs).toString('base64')}`;
}

const CSS = `*{box-sizing:border-box}body{font-family:system-ui,"PingFang SC",sans-serif;margin:0;padding:24px;background:#f5f6f8;color:#222}h1{margin:0 0 4px;font-size:22px}.sub{color:#666;margin:0 0 16px}.toc{margin:0 0 20px;padding:10px 14px;background:#fff;border:1px solid #e2e4e8;border-radius:8px}.toc a{margin-right:12px;color:#2563eb;text-decoration:none}.modes{margin:0 0 16px}.modes button{margin-right:8px;padding:6px 14px;border:1px solid #c9cdd4;border-radius:6px;background:#fff;cursor:pointer}.modes button.on{background:#2563eb;color:#fff;border-color:#2563eb}section{margin:0 0 28px;padding:16px;background:#fff;border:1px solid #e2e4e8;border-radius:8px}section h2{margin:0 0 8px;font-size:17px}.tag{display:inline-block;margin-left:8px;padding:1px 8px;font-size:12px;border-radius:10px;background:#e0edff;color:#1d4ed8}.tag.new{background:#dcfce7;color:#15803d}.shots{display:flex;gap:12px;flex-wrap:wrap}.shot{flex:1 1 280px;min-width:0}.shot .cap{font-size:13px;color:#555;margin:0 0 4px}.shot img{width:100%;border:1px solid #ddd;border-radius:6px;cursor:zoom-in;background:#fafafa}body.m-before .shot.after,body.m-after .shot.before{display:none}.lists{display:flex;gap:24px;flex-wrap:wrap;margin-top:12px}.lists div{flex:1 1 240px}.lists h3{margin:0 0 6px;font-size:14px}.lists ul,.lists ol{margin:0;padding-left:20px;font-size:14px}.lists li{margin:2px 0}#lightbox{position:fixed;inset:0;display:none;align-items:center;justify-content:center;background:rgba(0,0,0,.75);z-index:9;cursor:zoom-out}#lightbox.show{display:flex}#lightbox img{max-width:94vw;max-height:94vh;border-radius:4px}`;

const JS = `var lb=document.getElementById('lightbox'),im=lb.querySelector('img');document.querySelectorAll('.shot img').forEach(function(g){g.addEventListener('click',function(){im.src=g.src;lb.classList.add('show')})});lb.addEventListener('click',function(){lb.classList.remove('show')});document.addEventListener('keydown',function(e){if(e.key==='Escape')lb.classList.remove('show')});document.querySelectorAll('.modes button').forEach(function(b){b.addEventListener('click',function(){document.body.className=b.dataset.mode==='before'?'m-before':b.dataset.mode==='after'?'m-after':'';document.querySelectorAll('.modes button').forEach(function(x){x.classList.toggle('on',x===b)})})});`;
export function buildComparisonHtml({
  title = '设计稿改动前 / 改动后对照',
  subtitle = '',
  items = [],
  baseDir = process.cwd(),
} = {}) {
  const esc = escapeHtml;
  const toc = items.map((it, i) => {
    const id = esc(it.id ?? `item-${i + 1}`);
    return `<a href="#surface-${id}">${esc(it.title ?? it.label ?? it.id ?? `改动 ${i + 1}`)}</a>`;
  }).join('');
  const sections = items.map((it, i) => {
    const id = esc(it.id ?? `item-${i + 1}`);
    const before = toDataUri(it.beforeDataUrl || it.beforePath || '', baseDir);
    const after = toDataUri(it.afterDataUrl || it.afterPath || '', baseDir);
    const isNew = it.change === 'new' || it.mode === 'new' || !before;
    const tag = isNew
      ? '<span class="tag new">全新界面</span>'
      : '<span class="tag">改现有界面</span>';
    const name = esc(it.title ?? it.label ?? it.id ?? `改动 ${i + 1}`);
    const shots = [
      !isNew && before
        ? `<div class="shot before"><p class="cap">改动前</p><img src="${esc(before)}" alt="${name} 改动前"></div>`
        : '',
      after
        ? `<div class="shot after"><p class="cap">${isNew ? '改动后（新增）' : '改动后'}</p><img src="${esc(after)}" alt="${name} 改动后"></div>`
        : '',
    ].join('');
    const changes = (it.changes ?? []).map((c) => `<li>${esc(c)}</li>`).join('');
    const preserved = (it.preserved ?? []).map((c) => `<li>${esc(c)}</li>`).join('');
    return `<section id="surface-${id}"><h2>${name}${tag}</h2>`
      + `<div class="shots">${shots}</div>`
      + `<div class="lists"><div><h3>改动点</h3><ol>${changes}</ol></div>`
      + `<div><h3>完整保留</h3><ul>${preserved}</ul></div></div></section>`;
  }).join('\n');
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>${CSS}</style></head>
<body>
<h1>${esc(title)}</h1>
${subtitle ? `<p class="sub">${esc(subtitle)}</p>` : ''}
<nav class="toc">${toc}</nav>
<div class="modes">
<button type="button" data-mode="all" class="on">并排</button>
<button type="button" data-mode="before">只看改动前</button>
<button type="button" data-mode="after">只看改动后</button>
</div>
${sections}
<div id="lightbox"><img alt="放大预览"></div>
<script>${JS}</script>
</body>
</html>
`;
}

function main(argv) {
  let input = '', output = '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--input') input = argv[++i] ?? '';
    else if (argv[i] === '--output') output = argv[++i] ?? '';
  }
  if (!input || !output) {
    console.error('用法: node scripts/design-compare.mjs --input <spec.json> --output <out.html>');
    process.exitCode = 1;
    return;
  }
  const inputAbs = resolveSafe(process.cwd(), input);
  const spec = JSON.parse(fs.readFileSync(inputAbs, 'utf8'));
  const html = buildComparisonHtml({
    title: spec.title, subtitle: spec.subtitle,
    items: spec.items ?? [], baseDir: spec.baseDir ?? path.dirname(inputAbs),
  });
  fs.writeFileSync(output, html, 'utf8');
  console.log(`已生成 ${output}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
