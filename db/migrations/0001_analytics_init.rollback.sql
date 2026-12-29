-- Destroys all analytics data. No CASCADE: an unexpected object stops the rollback.
DROP TABLE analytics.daily_revenue;
DROP TABLE analytics.support_metrics;
DROP TABLE analytics.orders;
DROP TABLE analytics.customers;
DROP SCHEMA analytics;
