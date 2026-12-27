// 視聴者ページの接続フォームの状態。画面への反映は renderer.js が行う
window.relayForm = {
  create() {
    // 今の接続操作の識別子。切断と次の接続で進め、前の操作の結果を画面に反映しない
    let requestId = 0;
    let operating = false;

    return {
      // 接続の要求を出してから、結果が返るまで
      get operating() { return operating; },
      start() {
        operating = true;
        return ++requestId;
      },
      cancel() {
        requestId++;
        operating = false;
      },
      /**
       * 接続の要求の結果を反映する。
       *
       * @param {number} id start() が返した識別子。
       * @param {boolean} saved 保存まで終えたら true。
       * @param {HTMLInputElement} keyInput 接続キーの入力欄。
       * @return {boolean} 今の操作の結果で、画面を更新する必要があれば true。
       */
      finish(id, saved, keyInput) {
        if (id !== requestId) return false;
        operating = false;
        // 入力は、保存まで終えた場合だけ消す
        if (saved) keyInput.value = '';
        return true;
      },
    };
  },
};
