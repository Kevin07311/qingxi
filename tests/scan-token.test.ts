import assert from 'node:assert/strict';
import test from 'node:test';
import { cameraErrorMessage, tokenFromScan } from '../src/web/scanToken.js';

const token = 'a'.repeat(43);

test('Site QR scan accepts the scan link of the current scene and a bare token', () => {
  assert.equal(tokenFromScan('https://qingxi.example.com/scan#' + token), token);
  assert.equal(tokenFromScan('  ' + token + '\n'), token);
  for (const text of ['https://qingxi.example.com/scan#expired', 'https://qingxi.example.com/verify#' + token, token + 'x', '', '普通文字']) {
    assert.equal(tokenFromScan(text), '', text);
  }
});

test('Camera failures are explained with a next step', () => {
  assert.match(cameraErrorMessage(new DOMException('Permission denied', 'NotAllowedError')), /允许使用摄像头/);
  assert.match(cameraErrorMessage('NotAllowedError : Permission denied'), /允许使用摄像头/);
  assert.match(cameraErrorMessage(new DOMException('Could not start video source', 'NotReadableError')), /被其他程序占用/);
  assert.match(cameraErrorMessage('Requesting camera timed out'), /摄像头启动失败/);
});
