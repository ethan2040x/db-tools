WITH big AS (SELECT user_id, SUM(total_amount) AS s FROM orders GROUP BY user_id) SELECT u.name, big.s FROM big JOIN users u ON u.id = big.user_id WHERE big.s > 1000 ORDER BY big.s DESC
