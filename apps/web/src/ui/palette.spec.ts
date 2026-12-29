import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

const root = resolve(import.meta.dirname, '../..');
const paletteFile = 'public/registry.css';

const colorFunction = /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix)\(/iu;
const hexColor = /#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})\b/iu;
const namedColors = new Set(
  (
    'aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue ' +
    'blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue ' +
    'cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey ' +
    'darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon ' +
    'darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet ' +
    'deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen ' +
    'fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew ' +
    'hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon ' +
    'lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey ' +
    'lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey ' +
    'lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine ' +
    'mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue ' +
    'mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose ' +
    'moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid ' +
    'palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink ' +
    'plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon ' +
    'sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey ' +
    'snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white ' +
    'whitesmoke yellow yellowgreen'
  ).split(' '),
);

function hasLiteralColor(value: string) {
  return (
    hexColor.test(value) ||
    colorFunction.test(value) ||
    Array.from(value.matchAll(/(?<![-\w])[a-z]+(?![-\w])/giu)).some(([word]) =>
      namedColors.has(word.toLowerCase()),
    )
  );
}

/**
 * Lists the declarations that use a literal color. The `:root` custom properties of the palette
 * file are the one place where colors are defined.
 */
function literalColors(css: string, file: string) {
  const plain = css
    .replaceAll(/\/\*[\s\S]*?\*\//gu, '')
    .replaceAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/gu, '""')
    .replaceAll(/url\([^)]*\)/giu, 'url()');
  return Array.from(plain.matchAll(/([^{}]+)\{([^{}]*)\}/gu)).flatMap(
    ([, rawSelector = '', body = '']) => {
      const selector = rawSelector.trim();
      const definesPalette = selector === ':root' && file === paletteFile;
      return body
        .split(';')
        .map((declaration) => declaration.trim())
        .filter((declaration) => declaration.includes(':'))
        .filter((declaration) => !(definesPalette && declaration.startsWith('--')))
        .filter((declaration) => hasLiteralColor(declaration.slice(declaration.indexOf(':') + 1)))
        .map((declaration) => `${file} (${selector}): ${declaration}`);
    },
  );
}

describe('dashboard palette', () => {
  it('is the only place that defines colors', () => {
    const files = ['public', 'src'].flatMap((directory) =>
      readdirSync(join(root, directory), { encoding: 'utf8', recursive: true })
        .filter((name) => name.endsWith('.css'))
        .map((name) => `${directory}/${name}`),
    );
    expect(files).toContain(paletteFile);
    expect(
      files.flatMap((file) => literalColors(readFileSync(join(root, file), 'utf8'), file)),
    ).toEqual([]);
  });

  it.each(['#fa5928', 'rgb(0 0 0)', '1px solid Red'])('reports %s outside the palette', (value) => {
    expect(literalColors(`a { border: ${value}; }`, paletteFile)).toHaveLength(1);
    expect(literalColors(`:root { --line: ${value}; }`, 'src/other.css')).toHaveLength(1);
    expect(literalColors(`:root { --line: ${value}; }`, paletteFile)).toEqual([]);
  });

  it('accepts palette tokens, keywords and colors inside strings or comments', () => {
    const css = 'a { color: var(--red); fill: currentcolor; content: "red"; /* #fff */ }';
    expect(literalColors(css, paletteFile)).toEqual([]);
  });
});
