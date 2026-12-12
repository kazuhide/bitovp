# AISA metadata verifier

The verifier checks shot-relative sample times, the intersection of a shot and
its owning scene, containment of sampled subject boxes and interior advertising
boundaries. The Lean proofs use integer clock ticks and integer provider
coordinates. The agreement test calls both the executable and the production
TypeScript projection at the same boundaries.

```sh
cd verification/lean/aisa-insights
lake build
cd ../../..
pnpm --filter @bitovp/web exec tsx --test ../../verification/lean/aisa-insights/agreement.test.ts
```
