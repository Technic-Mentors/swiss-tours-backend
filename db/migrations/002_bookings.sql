CREATE TABLE IF NOT EXISTS `bookings` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `reference` VARCHAR(24) NOT NULL,
  `idempotency_key` VARCHAR(80) NULL,
  `status` ENUM('pending','pending_payment_verification','payment_verified','confirmed','rejected','cancelled','completed') NOT NULL DEFAULT 'pending',
  `payment_method` ENUM('chauffeur','bank_transfer') NOT NULL,
  `full_name` VARCHAR(160) NOT NULL,
  `email` VARCHAR(190) NOT NULL,
  `phone` VARCHAR(60) NOT NULL,
  `country` VARCHAR(100) NULL,
  `pickup` VARCHAR(255) NOT NULL,
  `dropoff` VARCHAR(255) NOT NULL,
  `pickup_lat` DECIMAL(10,7) NULL,
  `pickup_lng` DECIMAL(10,7) NULL,
  `dropoff_lat` DECIMAL(10,7) NULL,
  `dropoff_lng` DECIMAL(10,7) NULL,
  `pickup_at` DATETIME NOT NULL,
  `return_at` DATETIME NULL,
  `return_trip` TINYINT(1) NOT NULL DEFAULT 0,
  `passengers` TINYINT UNSIGNED NOT NULL,
  `suitcases` TINYINT UNSIGNED NOT NULL DEFAULT 0,
  `waiting_minutes` SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  `flight_number` VARCHAR(40) NULL,
  `requirements` TEXT NULL,
  `vehicle_id` INT UNSIGNED NULL,
  `vehicle_name` VARCHAR(160) NOT NULL,
  `distance_km` DECIMAL(10,2) NULL,
  `duration_minutes` INT UNSIGNED NULL,
  `return_distance_km` DECIMAL(10,2) NULL,
  `return_duration_minutes` INT UNSIGNED NULL,
  `route_geometry` JSON NULL,
  `return_route_geometry` JSON NULL,
  `pricing_snapshot` JSON NULL,
  `estimated_total` DECIMAL(10,2) NULL,
  `final_price` DECIMAL(10,2) NULL,
  `manual_quote` TINYINT(1) NOT NULL DEFAULT 0,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`), UNIQUE KEY `uq_booking_reference` (`reference`), UNIQUE KEY `uq_booking_idempotency` (`idempotency_key`),
  KEY `idx_booking_status` (`status`), KEY `idx_booking_pickup_at` (`pickup_at`),
  KEY `idx_booking_created` (`created_at`), KEY `idx_booking_vehicle` (`vehicle_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `booking_payments` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `booking_id` INT UNSIGNED NOT NULL,
  `file_name` VARCHAR(255) NOT NULL,
  `stored_name` VARCHAR(255) NOT NULL,
  `mime_type` VARCHAR(100) NOT NULL,
  `file_size` INT UNSIGNED NOT NULL,
  `verification_status` ENUM('pending','verified','rejected') NOT NULL DEFAULT 'pending',
  `review_note` VARCHAR(500) NULL,
  `reviewed_by` INT UNSIGNED NULL,
  `reviewed_at` DATETIME NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`), KEY `idx_booking_payment_booking` (`booking_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `booking_status_history` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `booking_id` INT UNSIGNED NOT NULL,
  `old_status` VARCHAR(50) NULL,
  `new_status` VARCHAR(50) NOT NULL,
  `note` VARCHAR(500) NULL,
  `actor_id` INT UNSIGNED NULL,
  `actor_name` VARCHAR(160) NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`), KEY `idx_booking_history` (`booking_id`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `booking_admin_notes` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `booking_id` INT UNSIGNED NOT NULL,
  `admin_id` INT UNSIGNED NULL,
  `admin_name` VARCHAR(160) NULL,
  `note` TEXT NOT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`), KEY `idx_booking_notes` (`booking_id`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `vehicle_pricing` (
  `vehicle_id` INT UNSIGNED NOT NULL,
  `base_fare` DECIMAL(10,2) NULL,
  `per_km_rate` DECIMAL(10,2) NULL,
  `minimum_fare` DECIMAL(10,2) NULL,
  `is_available` TINYINT(1) NOT NULL DEFAULT 1,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`vehicle_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `fixed_route_pricing` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `route_name` VARCHAR(160) NOT NULL,
  `pickup_match` VARCHAR(255) NOT NULL,
  `dropoff_match` VARCHAR(255) NOT NULL,
  `vehicle_id` INT UNSIGNED NULL,
  `fixed_price` DECIMAL(10,2) NOT NULL,
  `is_enabled` TINYINT(1) NOT NULL DEFAULT 1,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`), KEY `idx_fixed_route_enabled` (`is_enabled`), KEY `idx_fixed_route_vehicle` (`vehicle_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `booking_settings` (
  `setting_key` VARCHAR(100) NOT NULL,
  `setting_value` TEXT NULL,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`setting_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
