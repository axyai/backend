import { NotImplementedException } from '@nestjs/common';
import { FilesController } from './files.controller';

describe('FilesController', () => {
  it('answers 501 on every route instead of pretending to work', () => {
    const controller = new FilesController();
    for (const call of [
      () => controller.create(),
      () => controller.findAll(),
      () => controller.findOne(),
      () => controller.update(),
      () => controller.remove(),
    ]) {
      expect(call).toThrow(NotImplementedException);
    }
  });
});
