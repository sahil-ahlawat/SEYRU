# Seyru • start here

This is a build brief, original asset kit, design reference and release toolkit. It does not contain an implemented messenger. The canonical instructions are at ../AGENTS.md. All commands below start at the repository root. Do not unpack a second folder around this kit.

## Owner workflow

1. Extract the archive outside the agent's working copy. In the GitHub web interface at https://github.com/sahil-ahlawat/SEYRU choose main, Add file, Upload files. Drag AGENTS.md and the whole seyru directory together, preserving its structure. If AGENTS.md exists merge the instructions instead of replacing it. Review the diff and commit. If main is protected, merge through a pull request. Upload the extracted files, not the ZIP.
2. Alternatively copy the extracted files into a clean separate clone on main. Review git status, git add -- AGENTS.md seyru, git diff --cached --stat, git commit -m "Add Seyru agent brief and store assets", git push origin main. Use only one of the two upload approaches.
3. In the agent's existing clone check git status --short --branch and git remote -v locally. If clean and already on main, run git pull --ff-only origin main. Preserve local edits or divergent commits. Never force reset. If not cloned use git clone https://github.com/sahil-ahlawat/SEYRU.git then cd SEYRU. Git pull synchronizes files. Send the kickoff instruction in the agent session to begin.
4. Keep the full standalone prompt outside Git. The root file plus companion documents already contain the same contract.

## Paste into the coding agent

Read AGENTS.md at the repository root and all referenced Seyru specifications, designs and release files. Implement Seyru end to end in this checkout. Start now at M0, continue through M6 and verify P01–P10, S01–S05, B01–B03, T01–T12 and R01–R06. Use the included design and artwork. Keep a resumable STATUS.md with actual evidence. Do not stop after planning, scaffolding or the demo. Complete every independent task even when hardware, access or signing is missing. Never weaken security, claim unrun tests, publish, push or spend money. Return build paths, commands, results, gaps and exact owner actions.

## Kit verification and release workflow

Use Python 3.10+ with Pillow installed in a tool-only virtual environment. On Windows, use py -3 or the venv interpreter. Use Node 24 for the old demo tests.

    python3 -m venv .venv
    .venv/bin/python -m pip install Pillow
    .venv/bin/python seyru/tools/check.py
    node --test seyru/reference/gate.test.mjs

The demo does not enforce native security. Do not package it. Open seyru/design/overview.png and design/boards.html locally. Artwork sources are in design. The store folder has exact listing graphics and English copy. Read store/RELEASE.md before filling console fields.

Fill a PRIVATE copy of store/operator.example.json outside Git with operator-approved text, no keys. Use python3 seyru/tools/pages.py /absolute/path/to/private-copy.json to build release/web. Running without arguments regenerates draft pages with placeholders. Review generated text, fill actual policies and have the operator approve it before publishing. Avoid including sensitive information in public pages. Only serve release/web, never the repository. Complete reviewer notes privately in a release working copy. Replace OPEN in the last CSV column with VERIFIED and a dated reference after reviewing each real data flow. Use tools/capture.py per the runbook. Run python3 seyru/tools/check.py --release with --ipad if applicable. Initial release validation must fail. Record factual evidence in release/android-signing.md, ios-signing.md, security-review.md, device-tests.md, owner-approval.md and store-review.md under the same release directory. Include SHA, date, reviewer, outcome and evidence locations, never secrets. Validation checks format and presence only. It cannot prove security or grant approval. Keep release files, credentials, environment folders and signed outputs outside version control. Add appropriate root ignore rules in M0.
