begin;
set local lock_timeout='5s';
set local statement_timeout='60s';
select cron.schedule('riverbanc-financial-document-analysis','* * * * *','select private.run_financial_analysis_worker()');
commit;
