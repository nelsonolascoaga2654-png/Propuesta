<?php
declare(strict_types=1);

// XAMPP defaults: MySQL user "root" and an empty password.
// Change these values if your local MariaDB credentials differ.
return [
    'host' => '127.0.0.1',
    'port' => 3306,
    'database' => 'control_pagos',
    'user' => 'root',
    'password' => '',
    'storage' => __DIR__ . '/storage/receipts',
];
