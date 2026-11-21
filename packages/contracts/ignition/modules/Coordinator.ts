import { buildModule } from '@nomicfoundation/hardhat-ignition/modules';

export default buildModule('CoordinatorDeployment', (m) => {
  const coordinator = m.contract('Coordinator', [
    m.getParameter('merchant'),
    m.getParameter('maker'),
    m.getParameter('operator'),
  ]);
  return { coordinator };
});
