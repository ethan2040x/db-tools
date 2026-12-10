SELECT user_id, SUM(total_amount) AS s FROM orders GROUP BY user_id ORDER BY 2 DESC LIMIT 5
