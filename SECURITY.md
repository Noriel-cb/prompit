# Security Policy

PROMPIT runs AI models on your own computer and lets them read and change files inside the folders you give it. Its safety guardrails are part of the product, not an add-on. We treat a way around them as a security vulnerability.

## Supported versions

Only the latest release gets security fixes. Please update before reporting.

## Reporting a vulnerability

**Do not open a public issue, discussion or pull request for a security problem.**

Report it privately through the official channel:

**GitHub private report.** On this repository open the **Security & quality** tab, then **Advisories**, then **Report a vulnerability**.

Reports sent anywhere else (social media, Discord, a public issue) are not official and may be missed.

Please include:

- the PROMPIT version and how you installed it (source, package or desktop installer),
- your operating system and engine (llama.cpp, vLLM or Pro-Strata),
- what you did, what happened, and what you expected,
- the smallest steps or proof of concept that show the problem,
- what an attacker could gain from it.

Never send real secrets, tokens or private files. Use made-up ones.

## Disclosure

- Give us **at least 48 hours of private notice** through an official channel before any public disclosure, so we can test, verify and patch. This is the minimum, and it applies to every report.
- For anything we confirm, we ask you to keep the details private until a fix is released or 90 days have passed, whichever comes first. If we need longer we will ask you, and say why.
- We will credit you in the release notes and the advisory unless you ask us not to.

## What you can expect from us

- An answer that we received your report, within 48 hours.
- A first assessment (confirmed, not a vulnerability, or needs more detail), within 7 days.
- A fix in a new release for a confirmed vulnerability, and a published security advisory once the fix is out.

PROMPIT is maintained by a very small team. There is no bug bounty.

## What counts

In scope, for example:

- reading or writing outside a folder the operator allowed (escaping the layered sandbox, the path walls or the read fences),
- running a command or reaching the network when the operator's settings forbid it,
- getting past the signed-file check at start-up, or making a changed file pass as signed,
- anything that lets a web page, a file in a project, or a model's output act with the operator's rights without the operator's say,
- leaking secrets PROMPIT stores,
- a flaw in a release package or installer we publish.

Out of scope:

- problems that need the operator to start PROMPIT with `--unsigned` or to turn a guardrail off on purpose,
- vulnerabilities in llama.cpp, vLLM, Deno or the operating system themselves (report those to their own projects; tell us if PROMPIT makes them worse),
- a model saying something wrong or unwanted, with no guardrail bypassed,
- forks and modified copies (report those to their maintainers).

## Responsible forking

PROMPIT is free software under the GNU AGPL-3.0. You may copy, change and share it under that licence, and nothing in this section takes any of those rights away. This section is a request, not a licence condition.

PROMPIT's guardrails exist so that a model working on your computer cannot quietly do more than you allowed. People who install a fork trust that it is at least as safe as the original. So, if you fork PROMPIT, we ask you to:

- **Keep the guardrails.** Do not remove or weaken the sandbox, the folder walls, the read fences, the approval steps, the signed-file check or the local-only network listeners.
- **Improve them instead.** If a guardrail is in your way, make it better or stronger, and tell us. We would like to learn from it.
- **Say what you changed.** The AGPL already requires modified versions to carry notices that they were changed. Please also state plainly, where your users will see it, any change that affects safety.
- **Sign with your own key.** A fork cannot carry PROMPIT's signature. Create your own key, and never present your build as an official PROMPIT release.
- **Report what you find.** If you discover a weakness in a guardrail while working on your fork, report it to us privately as described above.

The name PROMPIT and its logo are not licensed under the AGPL. A fork that removes or weakens these guardrails must not use the PROMPIT name or logo.
