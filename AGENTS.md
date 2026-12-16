| Workflow rule | Enforced by |
| --- | --- |
| Open and copy the session shown on the selected history row, even after a reviewer restarts. | `WorkflowRuns.command` resolves the saved result. The interrupted follow-up review test in `tests/workflows.test.mjs` checks both sessions after reload. |
| Recheck tracked session ownership after asynchronous work and before opening or launching an agent. | `checkSession` and `resolveWorkflowCli` in `workflow-turn.ts`, covered by the recall, CLI discovery and saved result tests. |
