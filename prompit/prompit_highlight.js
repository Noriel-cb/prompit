/*
 * PROMPIT's syntax highlighter. Original work, dependency-free.
 *
 * NOT the highlight.js project (highlightjs.org, BSD-3-Clause). It shares no
 * code, no architecture and no API with it: that one exposes `hljs` and is
 * built from per-language grammar objects, this one exposes a single
 * `highlightCode()` and is a hand-written index scanner. The file used to be
 * titled "highlight.js", which claimed a provenance it does not have.
 *
 * Exposes exactly one global: highlightCode(source, langHint) -> HTML string.
 *
 * Design notes:
 *  - Single pass, index based scanner. Strings / comments are consumed by
 *    bounded character loops rather than regexes, so there is no possible
 *    catastrophic backtracking and every branch is guaranteed to advance.
 *  - Escaping happens only at the moment a chunk of the ORIGINAL source is
 *    emitted. We never pre-escape and then re-tokenize escaped text.
 *  - Every source character is emitted exactly once, in order, so stripping
 *    tags + unescaping the output reproduces the input byte for byte.
 */
(function (global) {
  'use strict';

  var ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  var ESC_RE = /[&<>"']/g;
  function esc(s) { return s.replace(ESC_RE, function (ch) { return ESC[ch]; }); }
  function set(words) {
    var o = Object.create(null), a = words.split(/\s+/), i;
    for (i = 0; i < a.length; i++) if (a[i]) o[a[i]] = true;
    return o;
  }

  // ---------------------------------------------------------------------
  // Shared keyword fragments
  // ---------------------------------------------------------------------
  var CTRL_C = 'if else for while do return break continue switch case default goto try catch finally throw yield await match when';
  var Q = function (ch, opts) {
    opts = opts || {};
    return { q: ch, esc: opts.esc !== false, multi: !!opts.multi };
  };
  var DQ = Q('"'), SQ = Q("'"), BT = Q('`', { multi: true });

  // ---------------------------------------------------------------------
  // Language table. Each entry may define:
  //   line[]      line-comment prefixes
  //   block[][]   [start, end] block-comment pairs
  //   quotes[]    string delimiters ({q, esc, multi})
  //   triples[]   triple-quoted delimiters (python style)
  //   charQuote   char-literal quote (c/rust/java); falls back to plain text
  //   lifetimes   true => 'ident is a Rust lifetime, not a char literal
  //   preproc     true => '#' begins a preprocessor directive (whole line, k)
  //   kw/ctrl/ty  keyword sets
  //   defKw       keywords that introduce a definition name
  //   typeKw      keywords after which the next identifier is a type
  //   atIdent     '@' may start an identifier (gdscript / python decorators)
  //   dashIdent   '-' may appear inside identifiers (css)
  //   propColon   ident directly followed by ':' is a property/key (v)
  //   propEq      ident directly followed by '=' is an attribute/key (v)
  //   dotClass    class for ident after '.' (default 'v')
  //   tagNames    ident after '<' or '</' is a type (html)
  // ---------------------------------------------------------------------
  var L = {};

  L.js = {
    line: ['//'], block: [['/*', '*/']], quotes: [DQ, SQ, BT],
    kw: set('var let const function class extends new this super static get set of in instanceof typeof delete void export import from as default async delete with debugger public private protected readonly interface type enum implements declare namespace abstract override satisfies keyof infer'),
    ctrl: set(CTRL_C),
    ty: set('string number boolean any unknown never object symbol bigint undefined null true false void Array Object String Number Boolean Promise Map Set Date RegExp Error JSON Math Symbol Function'),
    defKw: set('function class async'), typeKw: set('class extends interface implements new type enum')
  };
  L.ts = L.js;

  L.py = {
    line: ['#'], block: [], quotes: [DQ, SQ], triples: ['"""', "'''"], atIdent: true,
    kw: set('def class lambda import from as global nonlocal pass del with assert async await yield in is not and or None True False self cls'),
    ctrl: set('if elif else for while return break continue try except finally raise match case'),
    ty: set('int float str bool bytes list dict tuple set frozenset object type complex range Exception ValueError TypeError KeyError IndexError RuntimeError'),
    defKw: set('def class'), typeKw: set('class')
  };

  L.gd = {
    line: ['#'], block: [], quotes: [DQ, SQ], triples: ['"""', "'''"], atIdent: true,
    kw: set('func var const extends signal onready export tool class_name class static enum setget breakpoint assert preload yield remote master puppet sync self in is as not and or null true false pass @export @onready @tool @icon @rpc @export_range @export_group @export_category await super'),
    ctrl: set('if elif else for while return break continue match when'),
    ty: set('Node Node2D Node3D Spatial Control CanvasItem Vector2 Vector2i Vector3 Vector3i Rect2 Transform2D Transform3D Basis Quat Quaternion Color Dictionary Array PackedByteArray PackedInt32Array PackedFloat32Array PackedStringArray PackedVector2Array PackedVector3Array PackedColorArray String StringName NodePath float int bool void Object Resource Sprite Sprite2D RigidBody2D CharacterBody2D KinematicBody2D Area2D CollisionShape2D AnimationPlayer Timer Label Button Input Callable Signal Variant'),
    defKw: set('func'), typeKw: set('class class_name extends')
  };

  L.rs = {
    line: ['//'], block: [['/*', '*/']], quotes: [DQ], charQuote: "'", lifetimes: true,
    kw: set('fn let mut const static struct enum trait impl mod use pub crate self Self super as where type dyn ref move unsafe extern box async await in union'),
    ctrl: set('if else for while loop return break continue match'),
    ty: set('i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64 bool char str String Vec Option Result Box Rc Arc HashMap HashSet Some None Ok Err true false'),
    defKw: set('fn'), typeKw: set('struct enum trait impl type union')
  };

  L.go = {
    line: ['//'], block: [['/*', '*/']], quotes: [DQ, Q('`', { esc: false, multi: true })], charQuote: "'",
    kw: set('func var const package import type struct interface map chan go defer range select fallthrough'),
    ctrl: set('if else for switch case default return break continue goto'),
    ty: set('int int8 int16 int32 int64 uint uint8 uint16 uint32 uint64 uintptr float32 float64 complex64 complex128 byte rune string bool error nil true false any'),
    defKw: set('func'), typeKw: set('type struct interface')
  };

  L.c = {
    line: ['//'], block: [['/*', '*/']], quotes: [DQ], charQuote: "'", preproc: true,
    kw: set('auto extern register static const volatile struct union enum typedef sizeof inline restrict'),
    ctrl: set(CTRL_C),
    ty: set('void char short int long float double signed unsigned bool size_t ssize_t int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t FILE NULL true false'),
    defKw: set(''), typeKw: set('struct union enum typedef')
  };
  L.cpp = {
    line: ['//'], block: [['/*', '*/']], quotes: [DQ], charQuote: "'", preproc: true,
    kw: L.c.kw, ctrl: L.c.ctrl, ty: L.c.ty, defKw: set(''), typeKw: L.c.typeKw
  };
  L.cpp.kw = set('auto extern register static const constexpr consteval volatile struct union enum class typedef sizeof inline template typename namespace using public private protected virtual override final friend operator new delete this nullptr explicit mutable static_cast dynamic_cast const_cast reinterpret_cast decltype noexcept co_await co_return co_yield');
  L.cpp.ty = set('void char short int long float double signed unsigned bool wchar_t char8_t char16_t char32_t size_t string wstring vector map set unordered_map unordered_set pair tuple shared_ptr unique_ptr weak_ptr optional variant true false nullptr NULL std');

  L.cs = {
    line: ['//'], block: [['/*', '*/']], quotes: [DQ], charQuote: "'",
    kw: set('using namespace class struct interface enum record public private protected internal static readonly const sealed abstract virtual override partial new this base var get set value async await lock params ref out in is as typeof nameof operator delegate event where yield unsafe fixed checked unchecked'),
    ctrl: set('if else for foreach while do switch case default return break continue goto try catch finally throw'),
    ty: set('void bool byte sbyte char decimal double float int uint long ulong short ushort object string dynamic String Int32 Task List Dictionary IEnumerable Nullable true false null'),
    defKw: set(''), typeKw: set('class struct interface enum record new')
  };

  L.java = {
    line: ['//'], block: [['/*', '*/']], quotes: [DQ], charQuote: "'",
    kw: set('package import class interface enum record extends implements public private protected static final abstract native synchronized transient volatile strictfp new this super instanceof var sealed permits'),
    ctrl: set('if else for while do switch case default return break continue try catch finally throw throws yield'),
    ty: set('void boolean byte char short int long float double String Object Integer Long Double Float Boolean Character List Map Set ArrayList HashMap Exception true false null'),
    defKw: set(''), typeKw: set('class interface enum record extends implements new')
  };

  L.json = {
    line: [], block: [], quotes: [DQ], propColon: true,
    kw: set('true false null'), ctrl: set(''), ty: set(''), defKw: set(''), typeKw: set('')
  };

  L.html = {
    line: [], block: [['<!--', '-->']], quotes: [DQ, SQ], dashIdent: true,
    propEq: true, tagNames: true,
    kw: set(''), ctrl: set(''), ty: set(''), defKw: set(''), typeKw: set('')
  };

  L.css = {
    line: [], block: [['/*', '*/']], quotes: [DQ, SQ], dashIdent: true,
    propColon: true, dotClass: 't',
    kw: set('important inherit initial unset none auto'),
    ctrl: set(''), ty: set(''), defKw: set(''), typeKw: set('')
  };

  L.sh = {
    line: ['#'], block: [], quotes: [Q('"', { multi: true }), Q("'", { esc: false, multi: true })],
    kw: set('function local export readonly declare source alias unset shift echo cd set trap eval exec printf read'),
    ctrl: set('if then elif else fi for while until do done case esac return break continue exit'),
    ty: set('true false'), defKw: set('function'), typeKw: set('')
  };

  L.bat = {
    line: ['REM ', 'rem ', '::'], block: [], quotes: [Q('"')], propEq: true,
    kw: set('set setlocal endlocal call echo shift exit pause title cls pushd popd'),
    ctrl: set('if else for goto do not exist defined errorlevel'),
    ty: set(''), defKw: set(''), typeKw: set('')
  };

  L.sql = {
    line: ['--'], block: [['/*', '*/']], quotes: [Q("'", { esc: false }), DQ], caseless: true,
    kw: set('select insert update delete from where into values set create table drop alter add column index view as distinct group by order limit offset join inner left right outer full on union all having primary key foreign references default constraint unique not null and or in exists between like is asc desc returning with using cascade'),
    ctrl: set('case when then else end if begin commit rollback'),
    ty: set('int integer bigint smallint serial text varchar char boolean bool date timestamp time numeric decimal real double float json jsonb uuid blob true false null'),
    defKw: set(''), typeKw: set('')
  };

  L.toml = {
    line: ['#', ';'], block: [], quotes: [DQ, SQ], triples: ['"""', "'''"], propEq: true,
    kw: set('true false'), ctrl: set(''), ty: set(''), defKw: set(''), typeKw: set('')
  };

  L.yaml = {
    line: ['#'], block: [], quotes: [DQ, SQ], dashIdent: true, propColon: true,
    kw: set('true false null yes no on off ~'), ctrl: set(''), ty: set(''), defKw: set(''), typeKw: set('')
  };

  L.md = {
    line: [], block: [['<!--', '-->']], quotes: [BT],
    kw: set(''), ctrl: set(''), ty: set(''), defKw: set(''), typeKw: set('')
  };

  // Fallback: strings, numbers, and the three common comment styles only.
  L.generic = {
    line: ['//', '#'], block: [['/*', '*/']], quotes: [DQ, SQ, BT],
    kw: set(''), ctrl: set(''), ty: set(''), defKw: set(''), typeKw: set(''),
    plainIdents: true
  };

  // Aliases + file extensions -> language key.
  var ALIAS = {
    javascript: 'js', node: 'js', jsx: 'js', mjs: 'js', cjs: 'js', typescript: 'ts', tsx: 'ts',
    python: 'py', py3: 'py', gdscript: 'gd', godot: 'gd', rust: 'rs', golang: 'go',
    h: 'c', cc: 'cpp', cxx: 'cpp', hpp: 'cpp', hxx: 'cpp', 'c++': 'cpp', csharp: 'cs',
    htm: 'html', xml: 'html', vue: 'html', svg: 'html', scss: 'css', sass: 'css', less: 'css',
    bash: 'sh', zsh: 'sh', shell: 'sh', ksh: 'sh', cmd: 'bat', batch: 'bat',
    yml: 'yaml', ini: 'toml', cfg: 'toml', conf: 'toml', markdown: 'md', text: 'generic', txt: 'generic'
  };

  function pickLang(hint) {
    if (typeof hint !== 'string') return L.generic;
    var h = hint.trim().toLowerCase();
    if (!h) return L.generic;
    h = h.replace(/^.*[\/\\]/, '');           // strip directories
    if (h.indexOf('.') !== -1) h = h.slice(h.lastIndexOf('.') + 1); // extension
    if (ALIAS[h]) h = ALIAS[h];
    return L[h] || L.generic;
  }

  // ---------------------------------------------------------------------
  // Character helpers
  // ---------------------------------------------------------------------
  function isDigit(c) { return c >= '0' && c <= '9'; }
  function isAlpha(c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c === '$' || c > '';
  }
  function isIdent(c, lang) {
    return isAlpha(c) || isDigit(c) || (lang.dashIdent && c === '-');
  }

  // Chars that may begin a token; everything else is copied through verbatim.
  function stopChars(lang) {
    if (lang._stops) return lang._stops;
    var s = Object.create(null), i, j;
    for (i = 0; i < lang.quotes.length; i++) s[lang.quotes[i].q] = true;
    if (lang.charQuote) s[lang.charQuote] = true;
    if (lang.triples) for (i = 0; i < lang.triples.length; i++) s[lang.triples[i][0]] = true;
    for (i = 0; i < lang.line.length; i++) s[lang.line[i][0]] = true;
    for (i = 0; i < lang.block.length; i++) s[lang.block[i][0][0]] = true;
    if (lang.preproc) s['#'] = true;
    s['.'] = true; // may start a float such as .5
    for (j = 0; j < 10; j++) s[String(j)] = true;
    lang._stops = s;
    return s;
  }

  // ---------------------------------------------------------------------
  // The tokenizer
  // ---------------------------------------------------------------------
  function highlightCode(source, langHint) {
    if (source === null || source === undefined) return '';
    if (typeof source !== 'string') source = String(source);
    var lang = pickLang(langHint), stops = stopChars(lang);
    var n = source.length, i = 0, out = [];
    var lastWord = '';   // previous identifier token (for `func NAME`)
    var lastSig = '';    // previous non-whitespace character

    // Emit a slice of the source with an optional CSS class.
    function push(start, end, cls) {
      var text = esc(source.slice(start, end));
      out.push(cls ? '<span class="' + cls + '">' + text + '</span>' : text);
    }
    function starts(str, at) { return source.startsWith(str, at); }
    // Next non-whitespace char at or after `p` (used for `name(` and `key:`).
    function peekSig(p) {
      while (p < n && (source[p] === ' ' || source[p] === '\t')) p++;
      return p < n ? source[p] : '';
    }

    while (i < n) {
      var c = source[i], start = i, k, done;

      // 1. Fast path: copy a run of uninteresting characters verbatim.
      if (!isAlpha(c) && !stops[c] && !(lang.atIdent && c === '@')) {
        var sawSig = false;
        while (i < n) {
          var d = source[i];
          if (isAlpha(d) || stops[d] || (lang.atIdent && d === '@')) break;
          if (d !== ' ' && d !== '\t' && d !== '\n' && d !== '\r') { lastSig = d; sawSig = true; }
          i++;
        }
        push(start, i, null);
        // Whitespace alone must not forget the previous word (`class  Foo`),
        // but any real punctuation ends the definition context.
        if (sawSig && lastSig !== '.' && lastSig !== '@') lastWord = '';
        continue;
      }

      // 2. Block comments (unterminated ones run to end of input).
      done = false;
      for (k = 0; k < lang.block.length; k++) {
        if (starts(lang.block[k][0], i)) {
          var endTok = lang.block[k][1];
          var at = source.indexOf(endTok, i + lang.block[k][0].length);
          i = at === -1 ? n : at + endTok.length;
          push(start, i, 'm');
          done = true; lastSig = ''; lastWord = '';
          break;
        }
      }
      if (done) continue;

      // 3. Line comments. In shell-likes a '#' only starts a comment at the
      //    beginning of a token, which our stop-char logic already guarantees.
      for (k = 0; k < lang.line.length; k++) {
        if (starts(lang.line[k], i)) {
          var nl = source.indexOf('\n', i);
          i = nl === -1 ? n : nl;
          push(start, i, 'm');
          done = true; lastSig = ''; lastWord = '';
          break;
        }
      }
      if (done) continue;

      // 4. Preprocessor directives (#include, #define ...) -> whole line.
      if (lang.preproc && c === '#') {
        var pnl = source.indexOf('\n', i);
        i = pnl === -1 ? n : pnl;
        push(start, i, 'k');
        lastSig = ''; lastWord = '';
        continue;
      }

      // 5. Triple-quoted strings (python / gdscript / toml).
      if (lang.triples) {
        for (k = 0; k < lang.triples.length; k++) {
          var t3 = lang.triples[k];
          if (starts(t3, i)) {
            var e3 = source.indexOf(t3, i + 3);
            i = e3 === -1 ? n : e3 + 3;
            push(start, i, 's');
            done = true; lastSig = 's'; lastWord = '';
            break;
          }
        }
        if (done) continue;
      }

      // 6. Char literals / Rust lifetimes.
      if (lang.charQuote && c === lang.charQuote) {
        var ce = scanChar(source, i, n);
        if (ce > 0) {
          i = ce; push(start, i, 's'); lastSig = 's'; lastWord = '';
          continue;
        }
        // Not a valid char literal: a lifetime or a stray quote. Emit the
        // quote as plain text and let the identifier rules handle the rest.
        i++; push(start, i, null); lastSig = "'";
        continue;
      }

      // 7. Strings.
      for (k = 0; k < lang.quotes.length; k++) {
        if (c === lang.quotes[k].q) {
          i = scanString(source, i, n, lang.quotes[k]);
          var cls = 's';
          // A quoted JSON/YAML key is a property name, not a value.
          if (lang.propColon && peekSig(i) === ':') cls = 'v';
          push(start, i, cls);
          done = true; lastSig = 's'; lastWord = '';
          break;
        }
      }
      if (done) continue;

      // 8. Numbers.
      if (isDigit(c) || (c === '.' && isDigit(source[i + 1] || ''))) {
        i = scanNumber(source, i, n);
        push(start, i, 'n');
        lastSig = '0'; lastWord = '';
        continue;
      }
      if (c === '.') { i++; push(start, i, null); lastSig = '.'; continue; }

      // 9. Identifiers / keywords.
      if (isAlpha(c) || (lang.atIdent && c === '@')) {
        if (c === '@') i++;
        while (i < n && isIdent(source[i], lang)) i++;
        if (i === start) { i++; push(start, i, null); lastSig = c; continue; }
        var word = source.slice(start, i);
        push(start, i, classifyIdent(word, lang, lastWord, lastSig, peekSig(i)));
        lastWord = word; lastSig = 'a';
        continue;
      }

      // 10. Anything else: one escaped character (guarantees progress).
      i++; push(start, i, null); lastSig = c;
    }

    return out.join('');
  }

  // Decide the CSS class for an identifier. Returns '' for plain text.
  function classifyIdent(word, lang, prevWord, prevChar, nextChar) {
    var key = lang.caseless ? word.toLowerCase() : word;
    if (prevChar === '.') return lang.dotClass || 'v';            // obj.prop
    if (lang.tagNames && (prevChar === '<' || prevChar === '/')) return 't';
    if (lang.defKw[prevWord]) return prevWord === 'class' ? 't' : 'f';
    if (lang.typeKw[prevWord]) return 't';
    if (lang.kw[key]) return 'k';
    if (lang.ctrl[key]) return 'c';
    if (lang.ty[key]) return 't';
    if (lang.plainIdents) return '';
    if (nextChar === '(') return 'f';                              // call site
    if (lang.propColon && nextChar === ':') return 'v';            // css/yaml key
    if (lang.propEq && nextChar === '=') return 'v';               // attr / ini key
    if (word.charCodeAt(0) === 64) return 'f';                     // @decorator
    if (word.length > 1 && word[0] >= 'A' && word[0] <= 'Z' && /[a-z]/.test(word)) return 't';
    return '';
  }

  // Consume a string starting at the opening quote; returns the index just
  // past the closing quote (or the end of the line / input if unterminated).
  function scanString(src, i, n, spec) {
    var quote = spec.q;
    i++;
    while (i < n) {
      var c = src[i];
      if (c === '\\' && spec.esc) { i += 2; continue; }
      if (c === quote) return i + 1;
      if (c === '\n' && !spec.multi) return i;   // unterminated: stop at EOL
      i++;
    }
    return n;
  }

  // Returns the index past a valid char literal, or -1 if this quote does not
  // open one (Rust lifetimes, stray apostrophes in comments-free text).
  function scanChar(src, i, n) {
    var j = i + 1;
    if (j >= n) return -1;
    if (src[j] === '\\') {
      j += 2;
      // \u{...} and \x41 style escapes
      while (j < n && src[j] !== "'" && src[j] !== '\n' && j - i < 12) j++;
    } else {
      if (src[j] === '\n' || src[j] === "'") return -1;
      j++;
    }
    return (j < n && src[j] === "'") ? j + 1 : -1;
  }

  // Consume a numeric literal: ints, floats, hex, binary, octal, scientific,
  // digit separators and trailing type suffixes (1.0f, 3u8, 10L, 1_000n).
  function scanNumber(src, i, n) {
    var c1 = src[i + 1];
    if (src[i] === '0' && c1 && 'xXbBoO'.indexOf(c1) !== -1) {
      i += 2;
      while (i < n && (/[0-9a-fA-F_]/).test(src[i])) i++;
    } else {
      while (i < n && (isDigit(src[i]) || src[i] === '_')) i++;
      // Fractional part, but not a Rust `1..10` range or a method call `1.max()`
      if (src[i] === '.' && isDigit(src[i + 1] || '')) {
        i++;
        while (i < n && (isDigit(src[i]) || src[i] === '_')) i++;
      } else if (src[i] === '.' && src[i + 1] !== '.' && !isAlpha(src[i + 1] || '')) {
        i++;
      }
      if (src[i] === 'e' || src[i] === 'E') {
        var j = i + 1;
        if (src[j] === '+' || src[j] === '-') j++;
        if (isDigit(src[j] || '')) { i = j; while (i < n && isDigit(src[i])) i++; }
      }
    }
    while (i < n && (/[a-zA-Z_0-9]/).test(src[i])) i++;   // suffix
    return i;
  }

  global.highlightCode = highlightCode;
})(typeof globalThis !== 'undefined' ? globalThis : this);
