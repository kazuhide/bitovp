# Native queue verification

From this directory, run `lake build` and `python3 -B test_agreement.py`.
The reference model identifies a worker by its consumer key and queue
name. It requires the complete set in the service journal and the complete
name set in Redis. Both releases must be covered during drain. Lean proves
that readiness requires every binding, that scanner selection is symmetric
under rollback, and that selecting the legacy scanner excludes inbox releases.

The differential test uses the checked-in TypeScript declaration, mutated
bindings, simulated journal entries and Redis clients, and fixture scanner
bytes. It compares the production Python decisions with the Lean executable.
It does not certify the host's installed scanners, database, or outstanding
work. Follow the [native deployment procedure](../../../deploy/main/README.md)
for host qualification.
