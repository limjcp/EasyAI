-- Task 5 carry: re-registering the same signed manifest must reuse one plan
-- row even under concurrent registration. Additive and idempotent so it can be
-- applied to databases that already contain duplicate-free plan data.
CREATE UNIQUE INDEX IF NOT EXISTS execution_plans_model_id_plan_hash_unique
  ON execution_plans (model_id, plan_hash);
