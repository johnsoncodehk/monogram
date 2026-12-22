// html.ts without `ignoreNameCase`: element names are compared exactly, those of the optional end tags too (xml.ts, the
// other grammar that compares exactly, has none).
import html from '../../html.ts';

const { ignoreNameCase: _, ...elements } = html.elements!;
export default { ...html, name: 'exactnames', scopeName: 'text.exactnames', elements };
