(() => {
  const form = document.getElementById('gateForm');
  const submit = document.getElementById('gateSubmit');
  const inputs = Array.from(document.querySelectorAll('.gate-code .digit'));
  if (!form || !submit || inputs.length !== 4) return;

  const update = () => {
    const value = inputs.map((input) => input.value).join('');
    inputs.forEach((input) => input.classList.toggle('filled', Boolean(input.value)));
    submit.disabled = value.length !== 4;
    return value;
  };

  const fillFromDigits = (digits, start = 0) => {
    digits.split('').slice(0, 4 - start).forEach((digit, offset) => {
      inputs[start + offset].value = digit;
    });
    update();
    const next = Math.min(start + digits.length, 3);
    inputs[next].focus();
    inputs[next].select();
  };

  inputs.forEach((input, index) => {
    input.addEventListener('input', () => {
      const digits = input.value.replace(/\D/g, '');
      if (digits.length > 1) {
        fillFromDigits(digits, index);
      } else {
        input.value = digits;
        update();
        if (digits && index < 3) {
          inputs[index + 1].focus();
        }
      }
    });

    input.addEventListener('keydown', (event) => {
      if (event.key === 'Backspace' && !input.value && index > 0) {
        event.preventDefault();
        inputs[index - 1].value = '';
        inputs[index - 1].focus();
        update();
      } else if (event.key === 'ArrowLeft' && index > 0) {
        event.preventDefault();
        inputs[index - 1].focus();
        inputs[index - 1].select();
      } else if (event.key === 'ArrowRight' && index < 3) {
        event.preventDefault();
        inputs[index + 1].focus();
        inputs[index + 1].select();
      }
    });

    input.addEventListener('focus', () => input.select());

    input.addEventListener('paste', (event) => {
      const text = (event.clipboardData?.getData('text') || '').replace(/\D/g, '').slice(0, 4);
      if (!text) return;
      event.preventDefault();
      fillFromDigits(text, 0);
    });
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const code = update();
    if (!/^\d{4}$/.test(code)) return;
    window.location.assign('/' + code);
  });

  requestAnimationFrame(() => inputs[0].focus());
})();
