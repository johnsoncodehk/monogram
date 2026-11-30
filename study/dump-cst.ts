const { createParser } = await import(process.argv[2] + '/src/interpreter/interpreter.ts');
const ts = (await import(process.argv[2] + '/typescript.ts')).default;
const p = createParser(ts);
const src = process.argv[3];
const cst = p.parse(src);
const show = (n: any, d: number): void => {
  const t = src.slice(n.offset, n.end).replace(/\s+/g, ' ');
  if (n.children) { console.log('  '.repeat(d) + n.rule + '  «' + t.slice(0, 50) + '»'); n.children.forEach((c: any) => show(c, d + 1)); }
  else console.log('  '.repeat(d) + '.' + n.tokenType + ' ' + JSON.stringify(t));
};
show(cst, 0);
