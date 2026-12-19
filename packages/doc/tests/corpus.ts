/**
 * Markup a suggestion might carry, normal and hostile, with the shape it is cleaned as. The browser
 * project checks DOMPurify and cleanCore agree on every entry; the Node project checks cleanCore is
 * stable on them.
 */
import type { Shape } from '../src/html/clean.ts'

export const CORPUS: [html: string, shape: Shape][] = [
  // what typing produces
  ['Plain text', 'text'],
  [
    'Fling hosts the result, with <b>comments</b> and <a href="https://example.com/spec">versions</a>.',
    'text',
  ],
  [
    'A <i>word</i>, <strong>strong</strong>, <em>em</em>, <code>.docx</code> and a<br>break',
    'text',
  ],
  [
    'Ampersands &amp; angles &lt;b&gt; and a&nbsp;non-breaking space, "quotes" and \'apostrophes\'',
    'text',
  ],
  ['Émojis 🎉 and accents: café, naïve, Zürich', 'text'],
  [
    '<span class="tag new">Proposed</span> <abbr title="HyperText Markup Language">HTML</abbr>',
    'text',
  ],
  [
    '<time datetime="2026-12-19T10:00:00Z">19 December</time> <data value="42">forty-two</data>',
    'text',
  ],
  [
    '<bdo dir="rtl">reversed</bdo> <q lang="fr">bonjour</q> <sub>2</sub><sup>3</sup> <mark>m</mark> <s>s</s> <u>u</u>',
    'text',
  ],
  [
    '<a href="mailto:ana@example.com">mail</a> <a href="#top">top</a> <a href="/notes/page.html">page</a>',
    'text',
  ],
  [
    '<a href="../index.html#html">up</a> <a href="./x.html">here</a> <a href="notes/page.html?x=1">rel</a>',
    'text',
  ],
  ['<a href="HTTPS://EXAMPLE.COM">upper</a> <a href="">empty</a> <a>none</a>', 'text'],
  ['  leading and trailing whitespace  ', 'text'],
  ['line<br>break<br><br>twice<wbr>wbr', 'text'],
  // what the editor commits for lists and tables
  ['<li>One</li><li>Two <b>bold</b></li><li>Three</li>', 'list'],
  ['<ol><li>Made a list</li></ol>', 'list'],
  ['<ul class="ticks"><li>a</li><li value="3">b</li></ul>', 'list'],
  ['<li>Outer<ul><li>nested</li></ul></li>', 'list'],
  [
    '<thead><tr><th scope="col">Question</th><th>Owner</th></tr></thead><tbody><tr><td>Who?</td><td class="who">Design</td></tr></tbody>',
    'table',
  ],
  ['<tr><td>no tbody</td><td>here</td></tr>', 'table'],
  [
    '<caption>Caption</caption><colgroup><col span="2"></colgroup><tbody><tr><td colspan="2">wide</td></tr></tbody>',
    'table',
  ],
  [
    '<tbody><tr><th rowspan="2" scope="row">r</th><td>a</td></tr><tr><td>b</td></tr></tbody><tfoot><tr><td>f</td></tr></tfoot>',
    'table',
  ],
  ['<tbody><tr><td></td><td> </td></tr></tbody>', 'table'],
  // pasted from elsewhere
  [
    'Pasted <img src=x onerror="alert(1)"><script>alert(2)</script><b onclick="x()">safely</b> <a href="javascript:alert(3)">here</a>',
    'text',
  ],
  [
    '<p style="color:red" data-x="1" aria-label="l" id="i" contenteditable="true" title="t">para</p><div>div</div>',
    'text',
  ],
  [
    '<h1>Heading</h1><blockquote>quote</blockquote><pre>pre</pre><table><tr><td>cell</td></tr></table>',
    'text',
  ],
  ['<ul><li>list in a text block</li></ul>', 'text'],
  ['<b data-fling-editable="" data-fling-suggested="Ana">marks</b>', 'text'],
  ['<span style="font-weight:bold" class="x">styled</span>', 'text'],
  ['<font color="red">font</font> <center>centre</center> <marquee>m</marquee>', 'text'],
  [
    '<img src="a.png" alt="alt"><picture><source srcset="x"></picture><video><track></video>after',
    'text',
  ],
  [
    '<form><input value="v"><button>btn</button><select><option>o</option></select><textarea>ta <b>x</b></textarea></form>',
    'text',
  ],
  ['<iframe src="https://evil.test"></iframe><object data="x"></object><embed src="y">', 'text'],
  ['<style>b{color:red}</style><b>after style</b>', 'text'],
  ['<template><b>in template</b></template>shown', 'text'],
  ['x<noscript><b>noscript</b></noscript>shown', 'text'],
  ['<!-- a comment --><b>after comment</b>', 'text'],
  // hostile
  [
    '<a href="java\tscript:alert(1)">tab</a> <a href=" javascript:alert(1)">space</a> <a href="JaVaScRiPt:alert(1)">case</a>',
    'text',
  ],
  [
    '<a href="&#106;avascript:alert(1)">entity</a> <a href="data:text/html,<script>alert(1)</script>">data</a>',
    'text',
  ],
  [
    '<a href="vbscript:msgbox(1)">vb</a> <a href="file:///etc/passwd">file</a> <a href="tel:123">tel</a>',
    'text',
  ],
  ['<svg><script>alert(1)</script><b>svg</b></svg>after', 'text'],
  ['<math><mi><b>m</b></mi></math>after', 'text'],
  ['<b title="--></style><img src=x onerror=alert(1)>">breakout</b>', 'text'],
  ['<a title="</noscript><img src=x onerror=alert(1)>" href="/ok">t</a>', 'text'],
  ['<b><i>misnested</b></i> text', 'text'],
  ['<b>unclosed <i>tags', 'text'],
  ['</b>stray close</i>', 'text'],
  ['<p>one<p>two', 'text'],
  ['<a href="/a"><a href="/b">nested links</a></a>', 'text'],
  ['<xmp><b>xmp</b></xmp>after', 'text'],
  ['<plaintext><b>plain', 'text'],
  ['<li onclick="x()" style="color:red">item</li><script>bad()</script>', 'list'],
  ['<ul><li><img src=x onerror=alert(1)>i</li></ul><p>para</p>', 'list'],
  ['<tr><td onclick="x()" style="x" data-a="1">c</td></tr><script>alert(1)</script>', 'table'],
  ['</table><script>alert(1)</script><b>escaped</b>', 'table'],
  ['text directly in the table<tr><td>a</td></tr>', 'table'],
  ['<tr><td><div>block</div><table><tr><td>nested</td></tr></table></td></tr>', 'table'],
  ['<thead><tr><th>h</th></tr></thead><tr><td>implied body</td></tr>', 'table'],
  ['<td>bare cell</td>', 'table'],
  // what a document puts in its <head> when it comes first
  ['<noscript><b>noscript</b></noscript>shown', 'text'],
  ['<title>t</title><meta charset="x"><base href="https://evil.test/"><link rel="x">text', 'text'],
  [' \n <style>x</style> <b>after</b>', 'text'],
  ['<select><b>in select</b><option>o</option></select>', 'text'],
  ['<dialog open><b>d</b></dialog><details><summary>s</summary>body</details>', 'text'],
  ['<a href="/x" target="_blank" rel="noopener" download ping="https://t.test">attrs</a>', 'text'],
  ['<custom-el>custom</custom-el><my-widget onclick="x()"><b>w</b></my-widget>', 'text'],
]
