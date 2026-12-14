const defaultLayout = { left: 5, bottom: 6, width: 90 };

function validLayout(value) {
  return value && [value.left, value.bottom, value.width].every(Number.isFinite)
    && value.left >= 0 && value.bottom >= 0 && value.bottom <= 95
    && value.width >= 20 && value.width <= 100
    && value.left + value.width <= 100.00001;
}

module.exports = { defaultLayout, validLayout };
