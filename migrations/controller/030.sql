UPDATE usage_watermarks
SET review = 0
WHERE review = 1
  AND NOT EXISTS (
    SELECT 1 FROM usage_anomalies a
    WHERE a.assignment = usage_watermarks.assignment
      AND a.period = usage_watermarks.period
  );
