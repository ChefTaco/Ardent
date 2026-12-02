# Build a release-brief agent

Give an agent three short release documents and get a cited, digest-verified upgrade brief. The example submits an Ardent mission whose only tool grant is `artifact_write`. Edit `rule.txt` to change how the agent handles conflicting instructions.

## Build your first agent

From an Ardent checkout, use its supported Node.js version and point the starter at your tool-capable model. Replace the example endpoint and model name with the values from your server.

```sh
npm ci && npm run build && npm run client:build
export ARDENT_LLAMA_BASE_URL=http://127.0.0.1:8080
export ARDENT_LLAMA_MODEL=your-loaded-model
run=$(node client/examples/upgrade-brief/local.mjs demo)
cat "$run/brief.json"
node client/examples/upgrade-brief/grading/score.mjs "$run"
```

The launcher creates a private temporary profile and runs the real management API inside the process. The Ardent client submits the mission and downloads its verified artifact. Opening a network listener is optional. Change `client/examples/upgrade-brief/rule.txt`, repeat the last three commands, and compare the two briefs and their receipts. A correct result names the ledger and relay in order, the amended preflight, the retired command, and the source of each decision.

## Run against a local gateway

From an Ardent checkout with the repository's supported Node version and an available OpenAI-compatible model:

```sh
npm ci
npm run build
export ARDENT_HOME="$(mktemp -d)"
node dist/cli.js --profile brief init --non-interactive
export ARDENT_LLAMA_BASE_URL=http://127.0.0.1:8080
export ARDENT_LLAMA_MODEL=your-loaded-model
node dist/cli.js --profile brief gateway run
```

Keep the gateway running. In another terminal in the checkout, set `ARDENT_HOME` to the same directory (the init command prints the profile location). Run the example with the private environment file Ardent created:

```sh
export BRIEF_OUTPUT="$(mktemp -d)"
run=$(node --env-file="$ARDENT_HOME/profiles/brief/.env" client/examples/upgrade-brief/run.mjs demo)
cat "$run/brief.json"
node client/examples/upgrade-brief/grading/score.mjs "$run"
```

If the port is occupied, choose an unused port with `--api-port` at init and set `ARDENT_URL` to the matching loopback origin when running the client. Test the connection with `ardent --profile brief doctor` when using the installed CLI. The model must support tool calls. If the task fails, the runner prints its evidence directory and exits unsuccessfully; inspect the receipt and lineage there.

Try the practice packet, edit the rule, and repeat. The scorer checks the exact service order, current command, retired command, and three source citations. Each run gets its own output directory. The independent grader reads the answer key after the run. The agent receives only the chosen packet, objective, and editable rule.

## Run on a managed profile

Use a Magnus-managed Ardent profile with mission submission, lineage, and artifact downloads available to the operator. Set `MAGNUS_URL`, `MAGNUS_NODE`, `MAGNUS_PROFILE`, and `MAGNUS_TOKEN` in the operator environment. Run the same script from the checkout. In HiveXUI, open that profile’s Tasks & Artifacts to inspect the task ID printed by the runner. In Studio, project deliverables come from tasks submitted by the project conductor.

## Read the evidence

| Record | Owner | How to read it |
| --- | --- | --- |
| Submission, rule and packet digests | Starter | `submission.json` identifies the exact objective and task before following the event stream. |
| Model attempt and tool outcomes | Ardent | `lineage.json` has request IDs, timing, reported usage and artifact digests. Available directly and through compatible Magnus. |
| Routed model | Emberpath | A routed attempt can link to a gateway trace. Direct inference has no Emberpath trace. |
| Retrieved sources and fitted context | HiveMem, Emberfold | This starter supplies packet items directly. Its lineage alone cannot prove which portions survived fitting. |
| Reviewed revision and handoffs | ArdentStudio | Project tasks link imported artifacts to project revisions and execution history. Standalone runs have no Studio revision. |
| Study and deployment | Lucent, Magnus | Cognitive Lab comparisons and agent-definition validation serve separate purposes; a passing starter rubric does not promote a strategy or deploy an agent. |

Keep the private receipts locally. The packet files contain fictional data and are the common inputs for the starter and workflow comparison.
