ALTER TABLE `artifacts` ADD `size` integer CONSTRAINT "artifacts_size" CHECK("artifacts"."size" is null or (typeof("artifacts"."size") = 'integer' and "artifacts"."size" between 0 and 134217728));
