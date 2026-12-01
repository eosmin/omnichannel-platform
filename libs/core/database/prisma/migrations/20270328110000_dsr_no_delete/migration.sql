-- A data subject request is never removed by a role of the application. A closed request is the evidence of what was
-- kept and why a person was answered the way they were, and nothing in the application deletes one: no service, no worker and no retention job (the
-- foreign key of the organization is RESTRICT, and the store has none). The only statements that removed rows were suites run as the owner.
-- The role of the application and the one of the worker held DELETE only because the grant of 20261024182905 covers every table and later
-- tables inherit it. A bug or a wrong endpoint could erase that evidence with no brake in the database. UPDATE stays: the flow changes a request
-- from its intake to its end. TRUNCATE was never granted (it is revoked as well, so a later blanket grant does not bring it back).
-- Nothing is lost: only privileges change. The owner (the migrations and the suites) keeps its right.
REVOKE DELETE, TRUNCATE ON TABLE data_subject_requests FROM platform_app, platform_worker;
