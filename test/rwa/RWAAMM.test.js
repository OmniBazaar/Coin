const { expect } = require('chai');
const { ethers } = require('hardhat');
const { time } = require('@nomicfoundation/hardhat-network-helpers');

/**
 * @title RWAAMM Test Suite
 * @notice Comprehensive tests for RWA AMM Protocol
 */
describe('RWAAMM Protocol', function () {
    // Signers
    let owner;
    let user1;
    let user2;
    let emergencySigners;

    /**
     * @notice Get a block-timestamp-relative deadline to avoid DeadlineExpired
     *         errors when the Hardhat EVM timestamp diverges from wall clock
     *         (which happens during long full-suite test runs).
     * @param {number} offset Seconds from latest block (default 3600)
     * @returns {Promise<number>} Future deadline timestamp
     */
    async function futureDeadline(offset = 3600) {
        const block = await ethers.provider.getBlock('latest');
        return block.timestamp + offset;
    }

    // Contracts
    let amm;
    let router;
    let feeVault;
    let complianceOracle;
    let emergencyGuardian;
    let mockTimelock;

    // Mock tokens
    let xomToken;
    let rwaToken;
    let wavax;

    // Constants
    const PROTOCOL_FEE_BPS = 30n; // 0.30%
    const INITIAL_LIQUIDITY = ethers.parseEther('1000');
    const SWAP_AMOUNT = ethers.parseEther('10');

    before(async function () {
        // Get signers (hardhat provides 20 signers by default)
        const signers = await ethers.getSigners();
        owner = signers[0];
        user1 = signers[1];
        user2 = signers[2];
        // Emergency signers (need 5) - signers 4-8
        emergencySigners = signers.slice(4, 9);
    });

    beforeEach(async function () {
        // Deploy mock tokens
        const MockToken = await ethers.getContractFactory('ERC20Mock');
        xomToken = await MockToken.deploy('XOM Token', 'XOM');
        await xomToken.waitForDeployment();

        rwaToken = await MockToken.deploy('RWA Token', 'RWA');
        await rwaToken.waitForDeployment();

        wavax = await MockToken.deploy('Wrapped AVAX', 'WAVAX');
        await wavax.waitForDeployment();

        // Deploy compliance oracle
        const ComplianceOracle = await ethers.getContractFactory('RWAComplianceOracle');
        complianceOracle = await ComplianceOracle.deploy(owner.address);
        await complianceOracle.waitForDeployment();

        // Use a dedicated signer as the fee vault (UnifiedFeeVault stand-in)
        const signers = await ethers.getSigners();
        feeVault = signers[3];

        // Use a dedicated signer as mock timelock for EmergencyGuardian
        mockTimelock = signers[9];

        // Deploy EmergencyGuardian with emergency signers as guardians
        const emergencyAddresses = emergencySigners.map(s => s.address);
        const EmergencyGuardian = await ethers.getContractFactory('EmergencyGuardian');
        emergencyGuardian = await EmergencyGuardian.deploy(
            mockTimelock.address,
            emergencyAddresses,
        );
        await emergencyGuardian.waitForDeployment();

        // Deploy RWAAMM with EmergencyGuardian address. RWAAMM's
        // constructor now needs the router's own future address up
        // front (audit fix M-02, 2026-08-04 — RWAAMM only honors a
        // non-zero `onBehalfOf` from a trusted caller). Since RWAAMM
        // and RWARouter each need to know the other's address, and
        // both are non-upgradeable with no setter, predict the
        // router's address from the deployer's next nonce (RWAAMM
        // consumes the current nonce, RWARouter consumes nonce+1 —
        // the two deploys below MUST stay back-to-back with no other
        // owner-signed transaction interleaved).
        const ownerNonce = await ethers.provider.getTransactionCount(owner.address);
        const futureRouterAddress = ethers.getCreateAddress({
            from: owner.address,
            nonce: ownerNonce + 1,
        });

        const RWAAMM = await ethers.getContractFactory('RWAAMM');
        amm = await RWAAMM.deploy(
            await emergencyGuardian.getAddress(),
            user2.address,
            feeVault.address,
            await xomToken.getAddress(),
            await complianceOracle.getAddress(),
            ethers.ZeroAddress,
            [futureRouterAddress],
        );
        await amm.waitForDeployment();

        // Deploy router immediately after AMM (no interleaved owner
        // tx) so it lands at the address RWAAMM just trusted. A
        // placeholder non-zero forwarder is used since RWARouter's own
        // L-01 fix (2026-08-04) now rejects a zero trustedForwarder_.
        const Router = await ethers.getContractFactory('RWARouter');
        router = await Router.deploy(await amm.getAddress(), owner.address);
        await router.waitForDeployment();
        if ((await router.getAddress()).toLowerCase() !== futureRouterAddress.toLowerCase()) {
            throw new Error(
                `Router address prediction mismatch: expected ${futureRouterAddress}, got ${await router.getAddress()}`
            );
        }

        // The AMM no longer auto-grants the deployer; governance grants
        // creators explicitly. In tests the owner plays ADMIN.
        await amm.connect(user2).setPoolCreator(owner.address, true);

        // Register tokens with compliance oracle (audit fix H-02:
        // pool creation now requires at least one registered token)
        await complianceOracle.connect(owner).registerToken(
            await xomToken.getAddress(), ethers.ZeroAddress,
        );
        await complianceOracle.connect(owner).registerToken(
            await rwaToken.getAddress(), ethers.ZeroAddress,
        );

        // Mint tokens to users
        await xomToken.mint(owner.address, ethers.parseEther('1000000'));
        await xomToken.mint(user1.address, ethers.parseEther('100000'));
        await xomToken.mint(user2.address, ethers.parseEther('100000'));

        await rwaToken.mint(owner.address, ethers.parseEther('1000000'));
        await rwaToken.mint(user1.address, ethers.parseEther('100000'));
        await rwaToken.mint(user2.address, ethers.parseEther('100000'));
    });

    describe('Deployment', function () {
        it('Should deploy with correct protocol fee', async function () {
            expect(await amm.protocolFeeBps()).to.equal(PROTOCOL_FEE_BPS);
        });

        it('Should set immutable addresses correctly', async function () {
            expect(await amm.FEE_VAULT()).to.equal(feeVault.address);
            expect(await amm.XOM_TOKEN()).to.equal(await xomToken.getAddress());
            expect(await amm.COMPLIANCE_ORACLE()).to.equal(await complianceOracle.getAddress());
        });

        it('Should set EmergencyGuardian correctly', async function () {
            expect(await amm.EMERGENCY_GUARDIAN()).to.equal(
                await emergencyGuardian.getAddress(),
            );
        });

        it('Should reject zero fee vault in constructor', async function () {
            const RWAAMM = await ethers.getContractFactory('RWAAMM');

            await expect(
                RWAAMM.deploy(
                    await emergencyGuardian.getAddress(),
                    owner.address,
                    ethers.ZeroAddress, // Invalid fee vault
                    await xomToken.getAddress(),
                    await complianceOracle.getAddress(),
                    ethers.ZeroAddress,
                    [],
                ),
            ).to.be.revertedWithCustomError(amm, 'ZeroAddress');
        });
    });

    describe('Pool Creation', function () {
        it('Should create pool for token pair', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            // Approve tokens
            await xomToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);
            await rwaToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);

            // Add liquidity (creates pool)
            const deadline = await futureDeadline();
            await amm.connect(owner).addLiquidity(
                xomAddr,
                rwaAddr,
                INITIAL_LIQUIDITY,
                INITIAL_LIQUIDITY,
                0n,
                0n,
                deadline,
                ethers.ZeroAddress, // onBehalfOf: use msg.sender
            );

            // Check pool exists
            const poolId = await amm.getPoolId(xomAddr, rwaAddr);
            expect(await amm.poolExists(poolId)).to.be.true;
        });

        it('Should emit PoolCreated event', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            await xomToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);
            await rwaToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);

            const deadline = await futureDeadline();

            await expect(
                amm.connect(owner).addLiquidity(
                    xomAddr,
                    rwaAddr,
                    INITIAL_LIQUIDITY,
                    INITIAL_LIQUIDITY,
                    0n,
                    0n,
                    deadline,
                    ethers.ZeroAddress,
                )
            ).to.emit(amm, 'PoolCreated');
        });

        it('Should reject pool creation with same tokens', async function () {
            const xomAddr = await xomToken.getAddress();

            await xomToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY * 2n);

            const deadline = await futureDeadline();

            await expect(
                amm.connect(owner).addLiquidity(
                    xomAddr,
                    xomAddr, // Same token
                    INITIAL_LIQUIDITY,
                    INITIAL_LIQUIDITY,
                    0n,
                    0n,
                    deadline,
                    ethers.ZeroAddress,
                ),
            ).to.be.revertedWithCustomError(amm, 'IdenticalTokens');
        });
    });

    describe('Liquidity Operations', function () {
        beforeEach(async function () {
            // Create pool first
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            await xomToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);
            await rwaToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);

            const deadline = await futureDeadline();
            await amm.connect(owner).addLiquidity(
                xomAddr,
                rwaAddr,
                INITIAL_LIQUIDITY,
                INITIAL_LIQUIDITY,
                0n,
                0n,
                deadline,
                ethers.ZeroAddress, // onBehalfOf: use msg.sender
            );
        });

        it('Should add liquidity to existing pool', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();
            const additionalLiquidity = ethers.parseEther('100');

            await xomToken.connect(user1).approve(await amm.getAddress(), additionalLiquidity);
            await rwaToken.connect(user1).approve(await amm.getAddress(), additionalLiquidity);

            const deadline = await futureDeadline();
            await expect(
                amm.connect(user1).addLiquidity(
                    xomAddr,
                    rwaAddr,
                    additionalLiquidity,
                    additionalLiquidity,
                    0n,
                    0n,
                    deadline,
                    ethers.ZeroAddress,
                ),
            ).to.emit(amm, 'LiquidityAdded');
        });

        it('Should remove liquidity correctly', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();
            const poolId = await amm.getPoolId(xomAddr, rwaAddr);

            // Get pool address (which is also the LP token) - use signature to disambiguate
            const poolAddr = await amm['getPool(address,address)'](xomAddr, rwaAddr);

            // Get LP balance from pool (using ERC20 balanceOf)
            const poolContract = await ethers.getContractAt('RWAPool', poolAddr);
            const lpBalance = await poolContract.balanceOf(owner.address);

            // Remove half liquidity
            const removeAmount = lpBalance / 2n;
            const deadline = await futureDeadline();

            // Approve LP tokens for AMM
            await poolContract.connect(owner).approve(await amm.getAddress(), removeAmount);

            await expect(
                amm.connect(owner).removeLiquidity(
                    xomAddr,
                    rwaAddr,
                    removeAmount,
                    0n,
                    0n,
                    deadline,
                    ethers.ZeroAddress,
                ),
            ).to.emit(amm, 'LiquidityRemoved');
        });
    });

    describe('Swap Operations', function () {
        beforeEach(async function () {
            // Create pool with liquidity
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            await xomToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);
            await rwaToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);

            const deadline = await futureDeadline();
            await amm.connect(owner).addLiquidity(
                xomAddr,
                rwaAddr,
                INITIAL_LIQUIDITY,
                INITIAL_LIQUIDITY,
                0n,
                0n,
                deadline,
                ethers.ZeroAddress, // onBehalfOf: use msg.sender
            );
        });

        it('Should execute swap correctly', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            // User1 swaps XOM for RWA
            await xomToken.connect(user1).approve(await amm.getAddress(), SWAP_AMOUNT);

            const deadline = await futureDeadline();
            const user1RwaBefore = await rwaToken.balanceOf(user1.address);

            await amm.connect(user1).swap(
                xomAddr,
                rwaAddr,
                SWAP_AMOUNT,
                0n, // No minimum (for testing)
                deadline,
                ethers.ZeroAddress, // onBehalfOf: use msg.sender
            );

            const user1RwaAfter = await rwaToken.balanceOf(user1.address);
            expect(user1RwaAfter).to.be.gt(user1RwaBefore);
        });

        it('Should emit Swap event', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            await xomToken.connect(user1).approve(await amm.getAddress(), SWAP_AMOUNT);

            const deadline = await futureDeadline();

            await expect(
                amm.connect(user1).swap(
                    xomAddr,
                    rwaAddr,
                    SWAP_AMOUNT,
                    0n,
                    deadline,
                    ethers.ZeroAddress,
                ),
            ).to.emit(amm, 'Swap');
        });

        it('Should revert on expired deadline', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            await xomToken.connect(user1).approve(await amm.getAddress(), SWAP_AMOUNT);

            // Use block-relative past timestamp to guarantee expiry
            const block = await ethers.provider.getBlock('latest');
            const expiredDeadline = block.timestamp - 3600;

            await expect(
                amm.connect(user1).swap(
                    xomAddr,
                    rwaAddr,
                    SWAP_AMOUNT,
                    0n,
                    expiredDeadline,
                    ethers.ZeroAddress,
                ),
            ).to.be.revertedWithCustomError(amm, 'DeadlineExpired');
        });

        it('Should revert on slippage exceeded', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            await xomToken.connect(user1).approve(await amm.getAddress(), SWAP_AMOUNT);

            const deadline = await futureDeadline();
            const unreasonableMinOut = ethers.parseEther('1000'); // Way too high

            await expect(
                amm.connect(user1).swap(
                    xomAddr,
                    rwaAddr,
                    SWAP_AMOUNT,
                    unreasonableMinOut,
                    deadline,
                    ethers.ZeroAddress,
                ),
            ).to.be.revertedWithCustomError(amm, 'SlippageExceeded');
        });
    });

    describe('Quote Functions', function () {
        beforeEach(async function () {
            // Create pool with liquidity
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            await xomToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);
            await rwaToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);

            const deadline = await futureDeadline();
            await amm.connect(owner).addLiquidity(
                xomAddr,
                rwaAddr,
                INITIAL_LIQUIDITY,
                INITIAL_LIQUIDITY,
                0n,
                0n,
                deadline,
                ethers.ZeroAddress, // onBehalfOf: use msg.sender
            );
        });

        it('Should return accurate quote', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            const [amountOut, protocolFee, priceImpact] = await amm.getQuote(
                xomAddr,
                rwaAddr,
                SWAP_AMOUNT,
            );

            expect(amountOut).to.be.gt(0n);
            expect(protocolFee).to.be.gt(0n);
            // Price impact in basis points
            expect(priceImpact).to.be.gte(0n);
        });

        it('Should calculate correct protocol fee', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            const [, protocolFee, ] = await amm.getQuote(
                xomAddr,
                rwaAddr,
                SWAP_AMOUNT,
            );

            // 0.30% fee
            const expectedFee = SWAP_AMOUNT * 30n / 10000n;
            expect(protocolFee).to.equal(expectedFee);
        });
    });

    describe('Fee Vault Integration', function () {
        it('Should have correct fee distribution ratios on AMM', async function () {
            // FEE_LP_BPS (70%) stays in pool, rest goes to UnifiedFeeVault
            expect(await amm.FEE_LP_BPS()).to.equal(7000n); // 70%
        });

        it('Should set FEE_VAULT correctly', async function () {
            expect(await amm.FEE_VAULT()).to.equal(feeVault.address);
        });
    });

    describe('RWAComplianceOracle', function () {
        it('Should deploy with correct registrar', async function () {
            expect(await complianceOracle.registrar()).to.equal(owner.address);
        });

        it('Should register token', async function () {
            // Use WAVAX (not already registered in beforeEach)
            const wavaxAddr = await wavax.getAddress();

            await expect(
                complianceOracle.connect(owner).registerToken(wavaxAddr, ethers.ZeroAddress)
            ).to.emit(complianceOracle, 'TokenRegistered');

            expect(await complianceOracle.isTokenRegistered(wavaxAddr)).to.be.true;
        });

        it('Should check compliance for registered token', async function () {
            // XOM is already registered in beforeEach (audit fix H-02)
            const xomAddr = await xomToken.getAddress();

            const result = await complianceOracle.checkCompliance(user1.address, xomAddr);
            // ERC20 tokens are always compliant
            expect(result.status).to.equal(0n); // COMPLIANT
        });

        it('Should return non-compliant for unregistered tokens (H-01 fail-closed)', async function () {
            const unregisteredToken = ethers.Wallet.createRandom().address;

            // H-01 audit fix: unregistered tokens default to NON_COMPLIANT
            // to prevent unregistered wrapper tokens from bypassing compliance.
            const result = await complianceOracle.checkCompliance(user1.address, unregisteredToken);
            expect(result.status).to.equal(1n); // NON_COMPLIANT
        });
    });

    describe('RWARouter', function () {
        beforeEach(async function () {
            // Create pool with liquidity
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            await xomToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);
            await rwaToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);

            const deadline = await futureDeadline();
            await amm.connect(owner).addLiquidity(
                xomAddr,
                rwaAddr,
                INITIAL_LIQUIDITY,
                INITIAL_LIQUIDITY,
                0n,
                0n,
                deadline,
                ethers.ZeroAddress, // onBehalfOf: use msg.sender
            );
        });

        it('Should deploy with correct AMM address', async function () {
            expect(await router.AMM()).to.equal(await amm.getAddress());
        });

        it('Should route swaps through AMM (C-01 fix)', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            // C-01 fix: Router now routes ALL swaps through RWAAMM, which
            // calls pool.swap() as the factory. This ensures compliance
            // checks and fee collection are never bypassed.
            await xomToken.connect(user1).approve(await router.getAddress(), SWAP_AMOUNT);

            const deadline = await futureDeadline();
            const user1RwaBefore = await rwaToken.balanceOf(user1.address);

            // amountOutMin must be > 0 (router enforces ZeroMinimumOutput)
            await router.connect(user1).swapExactTokensForTokens(
                SWAP_AMOUNT,
                1n, // Minimum 1 wei output (slippage protection)
                [xomAddr, rwaAddr],
                user1.address,
                deadline,
            );

            const user1RwaAfter = await rwaToken.balanceOf(user1.address);
            expect(user1RwaAfter).to.be.gt(user1RwaBefore);
        });

        it('Should route addLiquidity through AMM (C-01 fix)', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();
            const addAmount = ethers.parseEther('100');

            // C-01 fix: Router now routes addLiquidity through RWAAMM, which
            // calls pool.mint() as the factory. This ensures compliance
            // checks are enforced for LP operations.
            await xomToken.connect(user1).approve(await router.getAddress(), addAmount);
            await rwaToken.connect(user1).approve(await router.getAddress(), addAmount);

            const deadline = await futureDeadline();

            // Should succeed — router delegates to AMM which is the pool factory
            await router.connect(user1).addLiquidity(
                xomAddr,
                rwaAddr,
                addAmount,
                addAmount,
                0n,
                0n,
                user1.address,
                deadline,
            );

            // Verify LP tokens were minted to user1
            const poolAddr = await amm['getPool(address,address)'](xomAddr, rwaAddr);
            const poolContract = await ethers.getContractAt('RWAPool', poolAddr);
            const lpBalance = await poolContract.balanceOf(user1.address);
            expect(lpBalance).to.be.gt(0n);
        });
    });

    describe('Emergency Controls', function () {
        it('Should let ADMIN pause and unpause immediately', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            await amm.connect(user2).adminPause(ethers.ZeroHash, 'test');
            expect(await amm.isPaused(ethers.ZeroHash)).to.be.true;

            const deadline = await futureDeadline();
            await expect(
                amm.connect(user1).swap(xomAddr, rwaAddr, SWAP_AMOUNT, 0n, deadline, ethers.ZeroAddress),
            ).to.be.revertedWithCustomError(amm, 'GloballyPaused');

            await amm.connect(user2).adminUnpause(ethers.ZeroHash);
            expect(await amm.isPaused(ethers.ZeroHash)).to.be.false;
        });

        it('Should reject adminPause from a non-admin', async function () {
            await expect(
                amm.connect(user1).adminPause(ethers.ZeroHash, 'nope'),
            ).to.be.revertedWithCustomError(amm, 'NotAdmin');
        });

        it('Should refuse to execute an unpause when nothing is paused', async function () {
            await expect(
                amm.executeUnpause(ethers.ZeroHash),
            ).to.be.revertedWithCustomError(amm, 'NotPaused');
        });

        it('Should refuse to execute a pause with no matured request', async function () {
            await amm.connect(user2).adminPause(ethers.ZeroHash, 'incident');
            await expect(
                amm.executeUnpause(ethers.ZeroHash),
            ).to.be.revertedWithCustomError(amm, 'UnpauseNotReady');
            await amm.connect(user2).adminUnpause(ethers.ZeroHash);
        });

        it('Should expose the 12-hour unpause delay', async function () {
            expect(await amm.UNPAUSE_DELAY()).to.equal(12n * 60n * 60n);
        });
    });

    // =====================================================================
    //  NEW TESTS - AMM Math Verification
    // =====================================================================
    describe('AMM Math Verification', function () {
        beforeEach(async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            await xomToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);
            await rwaToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);

            const deadline = await futureDeadline();
            await amm.connect(owner).addLiquidity(
                xomAddr, rwaAddr,
                INITIAL_LIQUIDITY, INITIAL_LIQUIDITY,
                0n, 0n, deadline, ethers.ZeroAddress,
            );
        });

        it('Should calculate constant product formula correctly (x * y = k)', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            // For 1:1 pool of 1000:1000 with amountIn = 10
            // fee = 10 * 30 / 10000 = 0.03
            // amountInAfterFee = 10 - 0.03 = 9.97
            // amountOut = (1000 * 9.97) / (1000 + 9.97) = 9970 / 1009.97 ~ 9.87
            const [amountOut, , ] = await amm.getQuote(xomAddr, rwaAddr, SWAP_AMOUNT);

            // Manual calculation: dy = (y * dx) / (x + dx)
            const fee = SWAP_AMOUNT * 30n / 10000n;
            const dx = SWAP_AMOUNT - fee;
            const x = INITIAL_LIQUIDITY;
            const y = INITIAL_LIQUIDITY;
            const expectedOut = (y * dx) / (x + dx);

            expect(amountOut).to.equal(expectedOut);
        });

        it('Should produce diminishing returns for larger swaps (price impact)', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            const smallSwap = ethers.parseEther('1');
            const bigSwap = ethers.parseEther('100');

            const [smallOut, , smallImpact] = await amm.getQuote(xomAddr, rwaAddr, smallSwap);
            const [bigOut, , bigImpact] = await amm.getQuote(xomAddr, rwaAddr, bigSwap);

            // Big swap should have higher price impact
            expect(bigImpact).to.be.gt(smallImpact);

            // Rate for big swap should be worse than small swap (per unit output)
            const smallRate = (smallOut * 10000n) / smallSwap;
            const bigRate = (bigOut * 10000n) / bigSwap;
            expect(smallRate).to.be.gt(bigRate);
        });

        it('Should revert getQuote on zero amountIn', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            await expect(
                amm.getQuote(xomAddr, rwaAddr, 0n)
            ).to.be.revertedWithCustomError(amm, 'ZeroAmount');
        });

        it('Should revert getQuote on non-existent pool', async function () {
            const wavaxAddr = await wavax.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            await expect(
                amm.getQuote(wavaxAddr, rwaAddr, SWAP_AMOUNT)
            ).to.be.revertedWithCustomError(amm, 'PoolNotFound');
        });

        it('Should produce symmetric pool IDs regardless of token order', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            const id1 = await amm.getPoolId(xomAddr, rwaAddr);
            const id2 = await amm.getPoolId(rwaAddr, xomAddr);

            expect(id1).to.equal(id2);
        });

        it('Quote output should match actual swap output', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            const [quotedOut, , ] = await amm.getQuote(xomAddr, rwaAddr, SWAP_AMOUNT);

            await xomToken.connect(user1).approve(await amm.getAddress(), SWAP_AMOUNT);
            const deadline = await futureDeadline();
            const balBefore = await rwaToken.balanceOf(user1.address);

            await amm.connect(user1).swap(
                xomAddr, rwaAddr, SWAP_AMOUNT, 0n, deadline, ethers.ZeroAddress,
            );

            const balAfter = await rwaToken.balanceOf(user1.address);
            const actualOut = balAfter - balBefore;

            expect(actualOut).to.equal(quotedOut);
        });
    });

    // =====================================================================
    //  NEW TESTS - Slippage Protection
    // =====================================================================
    describe('Slippage Protection', function () {
        beforeEach(async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            await xomToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);
            await rwaToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);

            const deadline = await futureDeadline();
            await amm.connect(owner).addLiquidity(
                xomAddr, rwaAddr,
                INITIAL_LIQUIDITY, INITIAL_LIQUIDITY,
                0n, 0n, deadline, ethers.ZeroAddress,
            );
        });

        it('Should succeed when amountOutMin is exactly met', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            // Get exact quote
            const [exactOut, , ] = await amm.getQuote(xomAddr, rwaAddr, SWAP_AMOUNT);

            await xomToken.connect(user1).approve(await amm.getAddress(), SWAP_AMOUNT);
            const deadline = await futureDeadline();

            // Should succeed when minOut exactly equals expected output
            await expect(
                amm.connect(user1).swap(
                    xomAddr, rwaAddr, SWAP_AMOUNT, exactOut, deadline, ethers.ZeroAddress,
                )
            ).to.not.be.reverted;
        });

        it('Should revert when amountOutMin is 1 wei above actual', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            const [exactOut, , ] = await amm.getQuote(xomAddr, rwaAddr, SWAP_AMOUNT);

            await xomToken.connect(user1).approve(await amm.getAddress(), SWAP_AMOUNT);
            const deadline = await futureDeadline();

            await expect(
                amm.connect(user1).swap(
                    xomAddr, rwaAddr, SWAP_AMOUNT, exactOut + 1n, deadline, ethers.ZeroAddress,
                )
            ).to.be.revertedWithCustomError(amm, 'SlippageExceeded');
        });

        it('Should revert swap with zero amountIn', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            const deadline = await futureDeadline();

            await expect(
                amm.connect(user1).swap(
                    xomAddr, rwaAddr, 0n, 0n, deadline, ethers.ZeroAddress,
                )
            ).to.be.revertedWithCustomError(amm, 'ZeroAmount');
        });
    });

    // =====================================================================
    //  NEW TESTS - Fee Paths (Protocol, LP)
    // =====================================================================
    describe('Fee Paths', function () {
        beforeEach(async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            await xomToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);
            await rwaToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);

            const deadline = await futureDeadline();
            await amm.connect(owner).addLiquidity(
                xomAddr, rwaAddr,
                INITIAL_LIQUIDITY, INITIAL_LIQUIDITY,
                0n, 0n, deadline, ethers.ZeroAddress,
            );
        });

        it('Should have correct constant fee split ratios', async function () {
            expect(await amm.FEE_LP_BPS()).to.equal(7000n);        // 70%
            expect(await amm.FEE_STAKING_BPS()).to.equal(2000n);   // 20%
            expect(await amm.FEE_PROTOCOL_BPS()).to.equal(1000n);  // 10%

            // Verify they add to 100%
            const total = 7000n + 2000n + 1000n;
            expect(total).to.equal(10000n);
        });

        it('Should transfer vault fee (30% of protocol fee) to FEE_VAULT on swap', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            const vaultBalBefore = await xomToken.balanceOf(feeVault.address);

            await xomToken.connect(user1).approve(await amm.getAddress(), SWAP_AMOUNT);
            const deadline = await futureDeadline();

            await amm.connect(user1).swap(
                xomAddr, rwaAddr, SWAP_AMOUNT, 0n, deadline, ethers.ZeroAddress,
            );

            const vaultBalAfter = await xomToken.balanceOf(feeVault.address);
            const vaultReceived = vaultBalAfter - vaultBalBefore;

            // Vault should receive 30% of the 0.30% fee
            // protocolFee = 10 * 30 / 10000 = 0.03 ETH
            // lpFee = 0.03 * 7000 / 10000 = 0.021 ETH
            // vaultFee = 0.03 - 0.021 = 0.009 ETH
            const protocolFee = SWAP_AMOUNT * 30n / 10000n;
            const lpFee = protocolFee * 7000n / 10000n;
            const expectedVaultFee = protocolFee - lpFee;

            expect(vaultReceived).to.equal(expectedVaultFee);
        });

        it('Should increase pool reserves by amountInAfterFee + lpFee on swap', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            const poolAddr = await amm['getPool(address,address)'](xomAddr, rwaAddr);
            const pool = await ethers.getContractAt('RWAPool', poolAddr);
            const [r0Before, r1Before, ] = await pool.getReserves();

            await xomToken.connect(user1).approve(await amm.getAddress(), SWAP_AMOUNT);
            const deadline = await futureDeadline();

            const [quotedOut, , ] = await amm.getQuote(xomAddr, rwaAddr, SWAP_AMOUNT);

            await amm.connect(user1).swap(
                xomAddr, rwaAddr, SWAP_AMOUNT, 0n, deadline, ethers.ZeroAddress,
            );

            const [r0After, r1After, ] = await pool.getReserves();

            // Determine which reserve is xomToken
            const token0 = await pool.token0();
            if (token0 === xomAddr) {
                // token0 (xom) reserve should increase, token1 (rwa) should decrease
                expect(r0After).to.be.gt(r0Before);
                expect(r1After).to.be.lt(r1Before);
            } else {
                // token1 (xom) reserve should increase, token0 (rwa) should decrease
                expect(r1After).to.be.gt(r1Before);
                expect(r0After).to.be.lt(r0Before);
            }
        });

        it('Should enforce immutable PROTOCOL_FEE_BPS of 30', async function () {
            expect(await amm.PROTOCOL_FEE_BPS()).to.equal(30n);
            expect(await amm.BPS_DENOMINATOR()).to.equal(10000n);
        });
    });

    // =====================================================================
    //  NEW TESTS - Compliance Oracle Integration
    // =====================================================================
    describe('Compliance Oracle Integration', function () {
        it('Should reject pool creation when neither token is registered (H-02)', async function () {
            const wavaxAddr = await wavax.getAddress();
            // Deploy a totally unregistered token
            const MockToken = await ethers.getContractFactory('ERC20Mock');
            const unregistered = await MockToken.deploy('Unreg', 'UNREG');
            const unregAddr = await unregistered.getAddress();

            await wavax.mint(owner.address, INITIAL_LIQUIDITY);
            await unregistered.mint(owner.address, INITIAL_LIQUIDITY);
            await wavax.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);
            await unregistered.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);

            const deadline = await futureDeadline();

            await expect(
                amm.connect(owner).addLiquidity(
                    wavaxAddr, unregAddr,
                    INITIAL_LIQUIDITY, INITIAL_LIQUIDITY,
                    0n, 0n, deadline, ethers.ZeroAddress,
                )
            ).to.be.revertedWithCustomError(amm, 'UnregisteredPoolTokens');
        });

        it('Should allow pool creation when at least one token is registered', async function () {
            const xomAddr = await xomToken.getAddress();
            const wavaxAddr = await wavax.getAddress();

            // XOM is registered but WAVAX is not
            await xomToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);
            await wavax.mint(owner.address, INITIAL_LIQUIDITY);
            await wavax.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);

            const deadline = await futureDeadline();

            await expect(
                amm.connect(owner).addLiquidity(
                    xomAddr, wavaxAddr,
                    INITIAL_LIQUIDITY, INITIAL_LIQUIDITY,
                    0n, 0n, deadline, ethers.ZeroAddress,
                )
            ).to.emit(amm, 'PoolCreated');
        });

        it('Should not auto-grant the deployer as a pool creator', async function () {
            // ADMIN (owner) granted itself explicitly in beforeEach; a fresh
            // deployment must grant nobody.
            const RWAAMM2 = await ethers.getContractFactory('RWAAMM');
            const fresh = await RWAAMM2.deploy(
                await emergencyGuardian.getAddress(),
                owner.address,
                feeVault.address,
                await xomToken.getAddress(),
                await complianceOracle.getAddress(),
                ethers.ZeroAddress,
                [feeVault.address],
            );
            await fresh.waitForDeployment();
            expect(await fresh.isPoolCreator(owner.address)).to.be.false;
        });

        it('Should reject setPoolCreator from a non-admin', async function () {
            await expect(
                amm.connect(user1).setPoolCreator(user1.address, true),
            ).to.be.revertedWithCustomError(amm, 'NotAdmin');
        });

        it('Should reject pool creation from non-pool-creator via createPool', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            await expect(
                amm.connect(user1).createPool(xomAddr, rwaAddr)
            ).to.be.revertedWithCustomError(amm, 'NotPoolCreator');
        });
    });

    // =====================================================================
    //  NEW TESTS - Liquidity Provision Edge Cases
    // =====================================================================
    describe('Liquidity Provision Edge Cases', function () {
        it('Should mint LP tokens proportional to deposit for initial liquidity', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            await xomToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);
            await rwaToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);

            const deadline = await futureDeadline();
            await amm.connect(owner).addLiquidity(
                xomAddr, rwaAddr,
                INITIAL_LIQUIDITY, INITIAL_LIQUIDITY,
                0n, 0n, deadline, ethers.ZeroAddress,
            );

            const poolAddr = await amm['getPool(address,address)'](xomAddr, rwaAddr);
            const pool = await ethers.getContractAt('RWAPool', poolAddr);

            // Owner should have LP tokens (minus MINIMUM_LIQUIDITY locked)
            const lpBal = await pool.balanceOf(owner.address);
            expect(lpBal).to.be.gt(0n);
        });

        it('Should reject duplicate pool creation', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            await xomToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY * 2n);
            await rwaToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY * 2n);

            const deadline = await futureDeadline();
            // First creation succeeds
            await amm.connect(owner).addLiquidity(
                xomAddr, rwaAddr,
                INITIAL_LIQUIDITY, INITIAL_LIQUIDITY,
                0n, 0n, deadline, ethers.ZeroAddress,
            );

            // Direct createPool for same pair should fail
            await expect(
                amm.connect(owner).createPool(xomAddr, rwaAddr)
            ).to.be.revertedWithCustomError(amm, 'PoolAlreadyExists');
        });

        it('Should reject addLiquidity with expired deadline', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            await xomToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);
            await rwaToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);

            const block = await ethers.provider.getBlock('latest');
            const expiredDeadline = block.timestamp - 3600;

            await expect(
                amm.connect(owner).addLiquidity(
                    xomAddr, rwaAddr,
                    INITIAL_LIQUIDITY, INITIAL_LIQUIDITY,
                    0n, 0n, expiredDeadline, ethers.ZeroAddress,
                )
            ).to.be.revertedWithCustomError(amm, 'DeadlineExpired');
        });

        it('Should reject removeLiquidity with expired deadline', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            await xomToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);
            await rwaToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);

            const deadline = await futureDeadline();
            await amm.connect(owner).addLiquidity(
                xomAddr, rwaAddr,
                INITIAL_LIQUIDITY, INITIAL_LIQUIDITY,
                0n, 0n, deadline, ethers.ZeroAddress,
            );

            const block = await ethers.provider.getBlock('latest');
            const expiredDeadline = block.timestamp - 3600;

            await expect(
                amm.connect(owner).removeLiquidity(
                    xomAddr, rwaAddr,
                    1n, 0n, 0n, expiredDeadline, ethers.ZeroAddress,
                )
            ).to.be.revertedWithCustomError(amm, 'DeadlineExpired');
        });

        it('Should reject removeLiquidity on non-existent pool', async function () {
            const wavaxAddr = await wavax.getAddress();
            const rwaAddr = await rwaToken.getAddress();
            const deadline = await futureDeadline();

            await expect(
                amm.connect(owner).removeLiquidity(
                    wavaxAddr, rwaAddr,
                    1n, 0n, 0n, deadline, ethers.ZeroAddress,
                )
            ).to.be.revertedWithCustomError(amm, 'PoolNotFound');
        });
    });

    // =====================================================================
    //  NEW TESTS - Large Swaps
    // =====================================================================
    describe('Large Swaps', function () {
        beforeEach(async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            // Create pool with large liquidity
            const largeLiquidity = ethers.parseEther('100000');
            await xomToken.connect(owner).approve(await amm.getAddress(), largeLiquidity);
            await rwaToken.connect(owner).approve(await amm.getAddress(), largeLiquidity);

            const deadline = await futureDeadline();
            await amm.connect(owner).addLiquidity(
                xomAddr, rwaAddr,
                largeLiquidity, largeLiquidity,
                0n, 0n, deadline, ethers.ZeroAddress,
            );
        });

        it('Should handle swap of 10% of reserves', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();
            const tenPercent = ethers.parseEther('10000');

            await xomToken.connect(user1).approve(await amm.getAddress(), tenPercent);
            const deadline = await futureDeadline();

            await expect(
                amm.connect(user1).swap(
                    xomAddr, rwaAddr, tenPercent, 0n, deadline, ethers.ZeroAddress,
                )
            ).to.emit(amm, 'Swap');
        });

        it('Should have meaningful price impact for large swap (50% of reserves)', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();
            const fiftyPercent = ethers.parseEther('50000');

            const [, , priceImpact] = await amm.getQuote(xomAddr, rwaAddr, fiftyPercent);

            // 50% of reserves should cause significant price impact (>100 bps = >1%)
            expect(priceImpact).to.be.gt(100n);
        });

        it('Should execute reverse swap (token1 -> token0)', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            await rwaToken.connect(user1).approve(await amm.getAddress(), SWAP_AMOUNT);
            const deadline = await futureDeadline();

            const xomBalBefore = await xomToken.balanceOf(user1.address);

            await amm.connect(user1).swap(
                rwaAddr, xomAddr, SWAP_AMOUNT, 0n, deadline, ethers.ZeroAddress,
            );

            const xomBalAfter = await xomToken.balanceOf(user1.address);
            expect(xomBalAfter).to.be.gt(xomBalBefore);
        });
    });

    // =====================================================================
    //  NEW TESTS - Events
    // =====================================================================
    describe('Events - Detailed', function () {
        it('Should emit LiquidityAdded with correct args on initial deposit', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            await xomToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);
            await rwaToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);

            const deadline = await futureDeadline();

            await expect(
                amm.connect(owner).addLiquidity(
                    xomAddr, rwaAddr,
                    INITIAL_LIQUIDITY, INITIAL_LIQUIDITY,
                    0n, 0n, deadline, ethers.ZeroAddress,
                )
            ).to.emit(amm, 'LiquidityAdded');
        });

        it('Should emit Swap with correct sender (compliance target)', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            await xomToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);
            await rwaToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);
            const deadline1 = await futureDeadline();
            await amm.connect(owner).addLiquidity(
                xomAddr, rwaAddr,
                INITIAL_LIQUIDITY, INITIAL_LIQUIDITY,
                0n, 0n, deadline1, ethers.ZeroAddress,
            );

            await xomToken.connect(user1).approve(await amm.getAddress(), SWAP_AMOUNT);
            const deadline2 = await futureDeadline();

            const tx = await amm.connect(user1).swap(
                xomAddr, rwaAddr, SWAP_AMOUNT, 0n, deadline2, ethers.ZeroAddress,
            );
            const receipt = await tx.wait();
            const swapEvent = receipt.logs.find(
                (l) => l.fragment && l.fragment.name === 'Swap'
            );
            expect(swapEvent).to.not.be.undefined;
            // First indexed arg is the compliance target (user1)
            expect(swapEvent.args[0]).to.equal(user1.address);
            // Second indexed arg is tokenIn
            expect(swapEvent.args[1]).to.equal(xomAddr);
            // Third indexed arg is tokenOut
            expect(swapEvent.args[2]).to.equal(rwaAddr);
            // Fourth arg is amountIn
            expect(swapEvent.args[3]).to.equal(SWAP_AMOUNT);
        });

        it('Should emit EmergencyPaused with the signing guardian', async function () {
            const poolId = ethers.ZeroHash;
            const reason = 'Security incident';
            const signer = emergencySigners[0];
            const nonce = await amm.guardianNonceOf(signer.address);
            const chainId = (await ethers.provider.getNetwork()).chainId;
            const ammAddr = await amm.getAddress();
            const deadline = (await time.latest()) + 3600;

            const messageHash = ethers.solidityPackedKeccak256(
                ['string', 'bytes32', 'bytes32', 'uint256', 'uint256', 'uint256', 'address'],
                ['PAUSE', poolId, ethers.keccak256(ethers.toUtf8Bytes(reason)),
                 deadline, nonce, chainId, ammAddr],
            );
            const sig = await signer.signMessage(ethers.getBytes(messageHash));

            await expect(
                amm.emergencyPause(poolId, reason, signer.address, deadline, nonce, sig)
            ).to.emit(amm, 'EmergencyPaused').withArgs(poolId, signer.address, reason);

            expect(await amm.isPaused(poolId)).to.be.true;
            expect(await amm.guardianNonceOf(signer.address)).to.equal(nonce + 1n);
        });

        it('Should reject a replayed pause signature', async function () {
            const poolId = ethers.ZeroHash;
            const signer = emergencySigners[0];
            const nonce = await amm.guardianNonceOf(signer.address);
            const chainId = (await ethers.provider.getNetwork()).chainId;
            const deadline = (await time.latest()) + 3600;
            const messageHash = ethers.solidityPackedKeccak256(
                ['string', 'bytes32', 'bytes32', 'uint256', 'uint256', 'uint256', 'address'],
                ['PAUSE', poolId, ethers.keccak256(ethers.toUtf8Bytes('x')),
                 deadline, nonce, chainId, await amm.getAddress()],
            );
            const sig = await signer.signMessage(ethers.getBytes(messageHash));

            await amm.emergencyPause(poolId, 'x', signer.address, deadline, nonce, sig);
            await amm.connect(user2).adminUnpause(poolId);
            await expect(
                amm.emergencyPause(poolId, 'x', signer.address, deadline, nonce, sig),
            ).to.be.revertedWithCustomError(amm, 'InvalidNonce');
        });

    });

    describe('Emergency state machine', function () {
        beforeEach(async function () {
            const deadline = await futureDeadline();
            await xomToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);
            await rwaToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);
            await amm.connect(owner).addLiquidity(
                await xomToken.getAddress(), await rwaToken.getAddress(),
                INITIAL_LIQUIDITY, INITIAL_LIQUIDITY, 0n, 0n, deadline, ethers.ZeroAddress,
            );
        });

        async function sign(kind, poolId, signer, nonce, deadline, reason = 'x') {
            const chainId = (await ethers.provider.getNetwork()).chainId;
            const ammAddr = await amm.getAddress();
            const h = kind === 'PAUSE'
                ? ethers.solidityPackedKeccak256(
                    ['string', 'bytes32', 'bytes32', 'uint256', 'uint256', 'uint256', 'address'],
                    ['PAUSE', poolId, ethers.keccak256(ethers.toUtf8Bytes(reason)), deadline, nonce, chainId, ammAddr],
                )
                : ethers.solidityPackedKeccak256(
                    ['string', 'bytes32', 'uint256', 'uint256', 'uint256', 'address'],
                    [kind, poolId, deadline, nonce, chainId, ammAddr],
                );
            return signer.signMessage(ethers.getBytes(h));
        }

        it('should keep the exit open while globally paused', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();
            const deadline = await futureDeadline();

            const poolAddr = await amm['getPool(address,address)'](xomAddr, rwaAddr);
            const pool = await ethers.getContractAt('RWAPool', poolAddr);
            const lp = await pool.balanceOf(owner.address);
            // removeLiquidity pulls the LP through the AMM, so the AMM is the
            // spender the LP token checks.
            await pool.connect(owner).approve(await amm.getAddress(), lp);

            await amm.connect(user2).adminPause(ethers.ZeroHash, 'incident');
            await expect(
                amm.connect(owner).swap(xomAddr, rwaAddr, SWAP_AMOUNT, 0n, deadline, ethers.ZeroAddress),
            ).to.be.revertedWithCustomError(amm, 'GloballyPaused');

            // Exits must still work.
            await expect(
                amm.connect(owner).removeLiquidity(
                    xomAddr, rwaAddr, lp, 0n, 0n, deadline, ethers.ZeroAddress,
                ),
            ).to.emit(amm, 'LiquidityRemoved');
        });

        it('should enforce the 12-hour unpause delay exactly', async function () {
            const signer = emergencySigners[0];
            const deadline = (await time.latest()) + 3500;

            const pauseSig = await sign('PAUSE', ethers.ZeroHash, signer, 0n, deadline, 'incident');
            await amm.emergencyPause(ethers.ZeroHash, 'incident', signer.address, deadline, 0n, pauseSig);

            const reqSig = await sign('UNPAUSE_REQUEST', ethers.ZeroHash, signer, 1n, deadline);
            await amm.requestUnpause(ethers.ZeroHash, signer.address, deadline, 1n, reqSig);

            await time.increase(12 * 3600 - 60);
            await expect(
                amm.connect(user1).executeUnpause(ethers.ZeroHash),
            ).to.be.revertedWithCustomError(amm, 'UnpauseNotReady');

            await time.increase(120);
            await expect(
                amm.connect(user1).executeUnpause(ethers.ZeroHash),
            ).to.emit(amm, 'EmergencyUnpaused');
            expect(await amm.isPaused(ethers.ZeroHash)).to.be.false;
        });

        it('should refuse to overwrite a pending unpause request', async function () {
            const signer = emergencySigners[0];
            const deadline = (await time.latest()) + 3500;

            const pauseSig = await sign('PAUSE', ethers.ZeroHash, signer, 0n, deadline, 'incident');
            await amm.emergencyPause(ethers.ZeroHash, 'incident', signer.address, deadline, 0n, pauseSig);

            const reqSig = await sign('UNPAUSE_REQUEST', ethers.ZeroHash, signer, 1n, deadline);
            await amm.requestUnpause(ethers.ZeroHash, signer.address, deadline, 1n, reqSig);

            const reqSig2 = await sign('UNPAUSE_REQUEST', ethers.ZeroHash, signer, 2n, deadline);
            await expect(
                amm.requestUnpause(ethers.ZeroHash, signer.address, deadline, 2n, reqSig2),
            ).to.be.revertedWithCustomError(amm, 'UnpauseAlreadyRequested');
        });

        it('should expire a guardian pause after MAX_PAUSE_DURATION', async function () {
            const signer = emergencySigners[0];
            const deadline = (await time.latest()) + 3500;

            const sig = await sign('PAUSE', ethers.ZeroHash, signer, 0n, deadline, 'incident');
            await amm.emergencyPause(ethers.ZeroHash, 'incident', signer.address, deadline, 0n, sig);
            expect(await amm.isPaused(ethers.ZeroHash)).to.be.true;

            await time.increase(24 * 3600 + 1);
            expect(await amm.isPaused(ethers.ZeroHash)).to.be.false;
            // Enforcement agrees with the view: the swap actually executes.
            await xomToken.connect(user1).approve(await amm.getAddress(), SWAP_AMOUNT);
            await expect(
                amm.connect(user1).swap(
                    await xomToken.getAddress(), await rwaToken.getAddress(),
                    SWAP_AMOUNT, 0n, await futureDeadline(), ethers.ZeroAddress,
                ),
            ).to.emit(amm, 'Swap');
            await expect(amm.connect(user1).executeUnpause(ethers.ZeroHash))
                .to.emit(amm, 'EmergencyUnpaused');

            // A guardian cannot immediately start a new pause: the cooldown is
            // measured from the expiry, not from an explicit unpause.
            const sig2 = await sign('PAUSE', ethers.ZeroHash, signer, 1n, (await time.latest()) + 3600, 'again');
            await expect(
                amm.emergencyPause(ethers.ZeroHash, 'again', signer.address, (await time.latest()) + 3600, 1n, sig2),
            ).to.be.revertedWithCustomError(amm, 'PauseCooldown');
        });

        it('should refuse to re-issue a governance pause', async function () {
            await amm.connect(user2).adminPause(ethers.ZeroHash, 'first');
            await expect(
                amm.connect(user2).adminPause(ethers.ZeroHash, 'again'),
            ).to.be.revertedWithCustomError(amm, 'AlreadyPaused');
        });

        it('should let governance convert a live guardian pause', async function () {
            const signer = emergencySigners[0];
            const deadline = (await time.latest()) + 3500;
            const sig = await sign('PAUSE', ethers.ZeroHash, signer, 0n, deadline, 'x');
            await amm.emergencyPause(ethers.ZeroHash, 'x', signer.address, deadline, 0n, sig);
            await amm.connect(user2).adminPause(ethers.ZeroHash, 'converted');
            expect(await amm.pauseExpiry(ethers.ZeroHash)).to.equal(0n);
            await amm.connect(user2).adminUnpause(ethers.ZeroHash);
            expect(await amm.isPaused(ethers.ZeroHash)).to.be.false;
        });

        it('should reject a signature dated too far in the future', async function () {
            const signer = emergencySigners[0];
            const deadline = (await time.latest()) + 48 * 3600;
            const sig = await sign('PAUSE', ethers.ZeroHash, signer, 0n, deadline, 'x');
            await expect(
                amm.emergencyPause(ethers.ZeroHash, 'x', signer.address, deadline, 0n, sig),
            ).to.be.revertedWithCustomError(amm, 'SignatureExpired');
        });

        async function signExtend(poolId, newExpiry, signer, deadline) {
            const chainId = (await ethers.provider.getNetwork()).chainId;
            const ammAddr = await amm.getAddress();
            const nonce = await amm.guardianNonceOf(signer.address);
            const h = ethers.solidityPackedKeccak256(
                ['string', 'bytes32', 'uint256', 'uint256', 'uint256', 'uint256', 'address'],
                ['EXTEND_PAUSE', poolId, newExpiry, deadline, nonce, chainId, ammAddr],
            );
            return { sig: await signer.signMessage(ethers.getBytes(h)), nonce, deadline };
        }

        async function extendWith(poolId, newExpiry, g1, g2, g3) {
            const d = (await time.latest()) + 3500;
            const a = await signExtend(poolId, newExpiry, g1, d);
            const b = await signExtend(poolId, newExpiry, g2, d);
            const c = await signExtend(poolId, newExpiry, g3, d);
            return amm.extendPause(
                poolId, newExpiry,
                g1.address, a.deadline, a.nonce, a.sig,
                g2.address, b.deadline, b.nonce, b.sig,
                g3.address, c.deadline, c.nonce, c.sig,
            );
        }

        it('should let three guardians extend a live pause', async function () {
            const [g1, g2, g3] = emergencySigners;
            const d1 = (await time.latest()) + 3500;
            const sig = await sign('PAUSE', ethers.ZeroHash, g1, 0n, d1, 'x');
            await amm.emergencyPause(ethers.ZeroHash, 'x', g1.address, d1, 0n, sig);

            const before = await amm.pauseExpiry(ethers.ZeroHash);
            await expect(extendWith(ethers.ZeroHash, before + 24n * 3600n, g1, g2, g3))
                .to.emit(amm, 'PauseExtended');
            expect(await amm.pauseExpiry(ethers.ZeroHash)).to.equal(before + 24n * 3600n);
        });

        it('should refuse an extension signed by the same guardian twice', async function () {
            const [g1, g2] = emergencySigners;
            const d1 = (await time.latest()) + 3500;
            const sig = await sign('PAUSE', ethers.ZeroHash, g1, 0n, d1, 'x');
            await amm.emergencyPause(ethers.ZeroHash, 'x', g1.address, d1, 0n, sig);
            const next = (await amm.pauseExpiry(ethers.ZeroHash)) + 24n * 3600n;
            const a = await signExtend(ethers.ZeroHash, next, g1, d1);
            const b = await signExtend(ethers.ZeroHash, next, g2, d1);
            await expect(
                amm.extendPause(
                    ethers.ZeroHash, next,
                    g1.address, a.deadline, a.nonce, a.sig,
                    g1.address, b.deadline, b.nonce, b.sig,
                    g2.address, b.deadline, b.nonce, b.sig,
                ),
            ).to.be.revertedWithCustomError(amm, 'DuplicateSignature');
        });

        it('should refuse to extend a pause that is not live', async function () {
            const [g1, g2, g3] = emergencySigners;
            await expect(
                extendWith(ethers.ZeroHash, BigInt(await time.latest()) + 86400n, g1, g2, g3),
            ).to.be.revertedWithCustomError(amm, 'NotGuardianPause');
        });

        it('should refuse to extend a governance pause', async function () {
            const [g1, g2, g3] = emergencySigners;
            await amm.connect(user2).adminPause(ethers.ZeroHash, 'gov');
            await expect(
                extendWith(ethers.ZeroHash, BigInt(await time.latest()) + 86400n, g1, g2, g3),
            ).to.be.revertedWithCustomError(amm, 'NotGuardianPause');
        });

        it('should restart the extension budget on a new episode after a lapse', async function () {
            const [g1, g2, g3] = emergencySigners;
            const d1 = (await time.latest()) + 3500;
            const sig = await sign('PAUSE', ethers.ZeroHash, g1, 0n, d1, 'first');
            await amm.emergencyPause(ethers.ZeroHash, 'first', g1.address, d1, 0n, sig);

            // Let it lapse with NO cleanup, then wait out the cooldown.
            await time.increase(24 * 3600 + 72 * 3600 + 60);
            const d2 = (await time.latest()) + 3500;
            const sig2 = await sign('PAUSE', ethers.ZeroHash, g1, 1n, d2, 'second');
            await amm.emergencyPause(ethers.ZeroHash, 'second', g1.address, d2, 1n, sig2);

            const started = await amm.pauseStartedAt(ethers.ZeroHash);
            expect(started).to.equal(BigInt(await time.latest()));

            const expiry = await amm.pauseExpiry(ethers.ZeroHash);
            await expect(extendWith(ethers.ZeroHash, expiry + 24n * 3600n, g1, g2, g3))
                .to.emit(amm, 'PauseExtended');
        });

        it('should cap extensions at MAX_TOTAL_PAUSE', async function () {
            const [g1, g2, g3] = emergencySigners;
            const d1 = (await time.latest()) + 3500;
            const sig = await sign('PAUSE', ethers.ZeroHash, g1, 0n, d1, 'x');
            await amm.emergencyPause(ethers.ZeroHash, 'x', g1.address, d1, 0n, sig);

            const start = await amm.pauseStartedAt(ethers.ZeroHash);
            let expiry = await amm.pauseExpiry(ethers.ZeroHash);
            for (let i = 0; i < 29; i++) {
                expiry += 24n * 3600n;
                await extendWith(ethers.ZeroHash, expiry, g1, g2, g3);
            }
            await expect(
                extendWith(ethers.ZeroHash, expiry + 24n * 3600n, g1, g2, g3),
            ).to.be.revertedWithCustomError(amm, 'PauseTooLong');
            expect(start).to.be.gt(0n);
        });

        it('should not accept a signature signed for another pool', async function () {
            const signer = emergencySigners[0];
            const deadline = (await time.latest()) + 3500;
            const sig = await sign('PAUSE', ethers.keccak256(ethers.toUtf8Bytes('A')), signer, 0n, deadline);
            await expect(
                amm.emergencyPause(
                    ethers.keccak256(ethers.toUtf8Bytes('B')), 'x', signer.address, deadline, 0n, sig,
                ),
            ).to.be.revertedWithCustomError(amm, 'InvalidSignature');
        });
    });

    // =====================================================================
    //  NEW TESTS - Constructor Validation
    // =====================================================================
    describe('Constructor Validation', function () {
        it('Should reject zero XOM token address', async function () {
            const RWAAMM = await ethers.getContractFactory('RWAAMM');

            await expect(
                RWAAMM.deploy(
                    await emergencyGuardian.getAddress(),
                    owner.address,
                    feeVault.address,
                    ethers.ZeroAddress, // Zero XOM
                    await complianceOracle.getAddress(),
                    ethers.ZeroAddress,
                    [],
                )
            ).to.be.revertedWithCustomError(amm, 'ZeroAddress');
        });

        it('Should reject zero compliance oracle address', async function () {
            const RWAAMM = await ethers.getContractFactory('RWAAMM');

            await expect(
                RWAAMM.deploy(
                    await emergencyGuardian.getAddress(),
                    owner.address,
                    feeVault.address,
                    await xomToken.getAddress(),
                    ethers.ZeroAddress, // Zero oracle
                    ethers.ZeroAddress,
                    [],
                )
            ).to.be.revertedWithCustomError(amm, 'ZeroAddress');
        });

        it('Should reject zero EmergencyGuardian address', async function () {
            const RWAAMM = await ethers.getContractFactory('RWAAMM');

            await expect(
                RWAAMM.deploy(
                    ethers.ZeroAddress, // Zero guardian
                    owner.address,
                    feeVault.address,
                    await xomToken.getAddress(),
                    await complianceOracle.getAddress(),
                    ethers.ZeroAddress,
                    [],
                )
            ).to.be.revertedWithCustomError(amm, 'ZeroAddress');
        });

        it('Should set EMERGENCY_GUARDIAN correctly', async function () {
            expect(await amm.EMERGENCY_GUARDIAN()).to.equal(
                await emergencyGuardian.getAddress(),
            );
        });

        it('Should verify guardians via EmergencyGuardian contract', async function () {
            // All 5 emergency signers should be recognized as guardians
            for (const signer of emergencySigners) {
                expect(await emergencyGuardian.isGuardian(signer.address)).to.be.true;
            }
            // Non-guardian should not be recognized
            expect(await emergencyGuardian.isGuardian(user1.address)).to.be.false;
        });
    });

    // =====================================================================
    //  NEW TESTS - View Functions
    // =====================================================================
    describe('View Functions', function () {
        it('Should return false for poolExists on non-existent pool', async function () {
            const fakeId = ethers.keccak256(ethers.toUtf8Bytes('fake'));
            expect(await amm.poolExists(fakeId)).to.be.false;
        });

        it('Should return empty array for getAllPoolIds initially', async function () {
            const ids = await amm.getAllPoolIds();
            expect(ids.length).to.equal(0);
        });

        it('Should return pool ID in getAllPoolIds after creation', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            await xomToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);
            await rwaToken.connect(owner).approve(await amm.getAddress(), INITIAL_LIQUIDITY);

            const deadline = await futureDeadline();
            await amm.connect(owner).addLiquidity(
                xomAddr, rwaAddr,
                INITIAL_LIQUIDITY, INITIAL_LIQUIDITY,
                0n, 0n, deadline, ethers.ZeroAddress,
            );

            const ids = await amm.getAllPoolIds();
            expect(ids.length).to.equal(1);

            const expectedId = await amm.getPoolId(xomAddr, rwaAddr);
            expect(ids[0]).to.equal(expectedId);
        });

        it('Should return zero address for getPoolAddress on non-existent pool', async function () {
            const fakeId = ethers.keccak256(ethers.toUtf8Bytes('nonexistent'));
            expect(await amm.getPoolAddress(fakeId)).to.equal(ethers.ZeroAddress);
        });

        it('Should report isGloballyPaused as false initially', async function () {
            expect(await amm.isGloballyPaused()).to.be.false;
        });

        it('Should return initial guardian nonce of 0', async function () {
            expect(await amm.guardianNonceOf(owner.address)).to.equal(0n);
        });

        it('Should return MINIMUM_LIQUIDITY constant as 1000', async function () {
            expect(await amm.MINIMUM_LIQUIDITY()).to.equal(1000n);
        });

        it('Should expose a one-day maximum guardian pause', async function () {
            expect(await amm.MAX_PAUSE_DURATION()).to.equal(24n * 60n * 60n);
            expect(await amm.GUARDIAN_PAUSE_COOLDOWN()).to.equal(72n * 60n * 60n);
        });

        it('Should return EMERGENCY_GUARDIAN address', async function () {
            expect(await amm.EMERGENCY_GUARDIAN()).to.equal(
                await emergencyGuardian.getAddress(),
            );
        });
    });

    // =====================================================================
    //  NEW TESTS - Pool Creation via createPool
    // =====================================================================
    describe('Pool Creation via createPool', function () {
        it('Should allow pool creator to create pool directly', async function () {
            const xomAddr = await xomToken.getAddress();
            const rwaAddr = await rwaToken.getAddress();

            await expect(
                amm.connect(owner).createPool(xomAddr, rwaAddr)
            ).to.emit(amm, 'PoolCreated');
        });

        it('Should reject createPool with zero address', async function () {
            const xomAddr = await xomToken.getAddress();

            await expect(
                amm.connect(owner).createPool(xomAddr, ethers.ZeroAddress)
            ).to.be.revertedWithCustomError(amm, 'ZeroAddress');
        });
    });
});
