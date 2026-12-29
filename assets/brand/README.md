# Tarlane brand

![Tarlane](hero.jpg)

For a repository header, use the wide banner above. For a link preview, use the
[social card](og.jpg). Both include the wordmark and need no extra title.

Use the orange three-bar mark with the name **Tarlane**. The stacked bars
also appear in the dashboard activity chart and in the stripes behind the npm
parcel and Docker container.

## Artwork

| File                             | Use                                                     |
| -------------------------------- | ------------------------------------------------------- |
| [Mark](mark.svg)                 | Primary mark on paper or deep ink, also the SVG favicon |
| [Inverse mark](mark-inverse.svg) | Deep ink on an orange background                        |
| [Light lockup](lockup-light.png) | Orange mark and ink wordmark on light surfaces          |
| [Dark lockup](lockup-dark.png)   | Orange mark and paper wordmark on dark surfaces         |
| [README banner](hero.jpg)        | Wide repository header, 2560 × 560                      |
| [Social card](og.jpg)            | Repository and product link previews, 1200 × 630        |

Keep the mark upright and leave clear space around it. Use the complete
lockup where the product name needs to be visible. Keep [the dashboard favicon](../../apps/web/public/favicon.svg) and the
[docs site](https://github.com/sandrinodm/tarlane/tree/docs-site) in sync with [mark.svg](mark.svg). For home screen icons, place the orange mark
on a deep ink square with room for rounded corners.

## Color

| Name          | Hex       | Use                                                           |
| ------------- | --------- | ------------------------------------------------------------- |
| Signal orange | `#FA5928` | Mark, activity bars, active navigation indicators and artwork |
| Deep ink      | `#172425` | Text on paper, primary buttons and dark surfaces              |
| Paper         | `#F8F8F3` | Light backgrounds and text on ink                             |
| Rust          | `#C03C19` | Links and focus indicators on paper                           |
| Teal          | `#00695B` | Positive states, selected controls and button hover           |
| Destructive   | `#A03218` | Errors and destructive actions                                |

## Apply the palette

Use orange for the mark and short highlights, rust for links on paper, and
ink text on orange. Pair status colors with a label or checkmark. The dashboard
defines these values in [registry.css](../../apps/web/public/registry.css).
Terminal examples pair a dark teal surface (`#132627`) with peach prompts
(`#FFC9A9`).

## Typography

Set the wordmark in Helvetica Neue Bold, with Arial Bold as the fallback
and tracking of −0.052em. The dashboard pairs Helvetica Neue with Geist Mono.
Documentation uses Inter for reading and JetBrains Mono for code.
