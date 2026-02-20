leep 15 && echo "=== Primary sees all 5 replicas ===" && psql "postgresql://replicator_admin:secret@localhost:5433/myapp" -c "SELECT client_addr, state, replay_lag FROM pg_stat_replication;" && echo "" && echo "=== HAProxy now routes across all 5 ===" && for i in 1 2 3 4 5 6 7 8 9 10; do psql "postgresql://replicator_admin:secret@localhost:5430/myapp" -t -c "SELECT 'query #$i → ' || inet_server_addr();"; done

command later to understand and use for

-- what is this
