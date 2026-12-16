| Workflow rule | Enforced by |
| --- | --- |
| Open and copy the session shown on the selected history row, even after a reviewer restarts. | `WorkflowRuns.command` resolves the saved result. The interrupted follow-up review test in `tests/workflows.test.mjs` checks both sessions after reload. |
