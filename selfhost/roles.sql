-- DB 처음 만들 때 한 번(docker-entrypoint-initdb.d). 마이그레이션이 쓰는 Supabase 역할 이름을 그대로 만든다.
-- authenticator 비밀번호는 install.sh가 띄운 뒤 ALTER ROLE로 넣는다(여기엔 비밀값을 두지 않는다).
create role anon nologin noinherit;
create role authenticated nologin noinherit;
create role service_role nologin noinherit bypassrls;
create role authenticator login noinherit;
grant anon, authenticated, service_role to authenticator;
grant usage on schema public to anon, authenticated, service_role;
