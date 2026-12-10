SELECT * FROM orders WHERE user_id % 10 = 0 AND status <> 'cancelled'
