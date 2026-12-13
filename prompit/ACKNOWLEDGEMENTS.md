# Acknowledgements

PROMPIT is a local interface for working with AI models. Many of the core engines that make it work, and the security tools that keep it safe, were built by other people. This page credits those projects and explains what each one does here.

The formal legal licences for these projects are kept in separate documents in this panel. This page is for giving credit, not legal compliance.

---

## llama.cpp

*Georgi Gerganov and contributors.*

Runs the local AI models directly on your computer, powered by the ggml math library underneath. Everything PROMPIT promises about privacy depends on models running locally on your own hardware at practical speeds. That achievement belongs to llama.cpp.

PROMPIT starts llama.cpp, monitors it, restarts it automatically if your graphics driver resets, and otherwise leaves model execution to it.

## stable-diffusion.cpp

*leejet and contributors.*

Generates images and videos locally. In Pump and Prop mode, pictures (and supported videos) are created by stable-diffusion.cpp's `sd-cli`, using the same ggml library and graphics card as your text model. PROMPIT passes it a prompt, the selected model files, and a clean temporary folder, then checks the output before saving anything into your project.

## Pro-Strata

*Strata: Niko1221 and the Strata contributors. PolyStrata: VecSzn and the PolyStrata contributors (now simplexai-labs). UnbiasedStrata: Robert Karl. And llama.cpp's server code, which its front end is built from.*

Lets large Mixture-of-Experts (MoE) AI models run on computers with smaller graphics cards by keeping the most frequently used parts ("experts") in graphics memory (VRAM) and storing the rest in system RAM or on disk. PROMPIT can launch this engine in place of llama.cpp under the Pro-Strata setting, which is PROMPIT's own MIT-licensed fork continuing the work of UnbiasedStrata, PolyStrata, and the original Strata engine. Nearly all of the underlying code is theirs, and upstream UnbiasedStrata works in the same slot. PROMPIT launches it from the file paths you configure and does not bundle or redistribute it.

### UnbiasedStrata

*Robert Karl.*

Pro-Strata is PROMPIT's fork of UnbiasedStrata, and UnbiasedStrata itself can still be run directly in the same setting.

https://github.com/robertkarl/UnbiasedStrata

### PolyStrata

*VecSzn and the PolyStrata contributors (now simplexai-labs).*

UnbiasedStrata forked PolyStrata, and its engine forms the core that Pro-Strata continues to build on.

https://github.com/simplexai-labs/PolyStrata

### Strata

*Niko1221 and the Strata contributors.*

The original engine in this lineage, which UnbiasedStrata forked and Pro-Strata carries forward.

https://github.com/Niko1221/Strata

## Deno

*Ryan Dahl and the Deno authors.*

Provides the foundation of PROMPIT's sandbox. Unattended runs can be left safely on their own because Deno blocks file access outside the project folder at the runtime level, below PROMPIT itself. Very few runtimes enforce permissions this strictly, and the design of Pump and Prop mode relies on it throughout.

## xterm.js

*The xterm.js authors and SourceLair.*

Powers the built-in terminal window. It has a notable lineage: xterm.js was forked from **term.js** by *Christopher Jeffrey*, which in turn was forked with permission from the JavaScript VT100 terminal written by *Fabrice Bellard* for jslinux in 2011. The terminal in PROMPIT descends directly from that work.

## PDF.js

*Mozilla and the PDF.js contributors.*

Reads PDFs inside PROMPIT's confined reader child and draws PDF pages inside PROMPIT's sandboxed browser viewer.

## Visual Studio Code

*Microsoft.*

Provides the Dark+ colour palette used for code syntax highlighting.

---

## Contributors

No outside contributors yet.

<!-- One per line as they arrive, newest last:
     - Name, for what they did
-->

---

## Bug Reports

Many parts of this app work reliably today because someone took the time to report a problem. Clear reproduction steps and a screenshot are often more valuable than a feature request, and the history of fixes here reflects other people's careful attention.
