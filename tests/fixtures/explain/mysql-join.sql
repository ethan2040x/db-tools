SELECT u.name, o.total_amount FROM users u JOIN orders o ON o.user_id = u.id WHERE u.city = '北京'
