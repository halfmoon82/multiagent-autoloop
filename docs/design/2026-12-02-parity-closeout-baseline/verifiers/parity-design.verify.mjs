// parity-closeout 设计基准校验器：核对对齐基准文档的关键章节与保护清单在位（合同测试口径）。
// 在只读 worktree 内由 design-verify 以净化子进程执行；只读文件，不写任何东西。
import { readFileSync } from 'node:fs';

const REF = 'docs/design/2026-12-02-parity-closeout-baseline/refs/parity-principles.html';
const html = readFileSync(REF, 'utf8');
const required = [
  '谁缺补谁',
  '以网页版为准',
  '取值同源且权威',
  'App 独有功能保护清单',
  '多控制台选择',
  '改名',
  '四类任务计数',
  '项目任务进度',
  '四类任务概览',
  '接下来待复查',
  '乐观上屏',
  '显式点「打断」才 steer',
  '附件',
];
const missing = required.filter(token => !html.includes(token));
if (missing.length) {
  console.error(`parity-design verify FAIL：基准文档缺关键内容：${missing.join('、')}`);
  process.exit(1);
}
console.log(`parity-design verify PASS：${required.length} 项关键内容在位`);
