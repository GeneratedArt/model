// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {GenArtProject} from "../src/GenArtProject.sol";
import {RoyaltySplitter} from "../src/RoyaltySplitter.sol";

contract Handler is Test {
    GenArtProject public immutable project;
    uint256 public immutable price;
    address[3] public actors = [address(0xA1), address(0xB2), address(0xC3)];
    mapping(uint256 => bytes32) public firstHash;
    uint256 public paid;
    uint256 public transfers;

    constructor(GenArtProject p, uint256 price_) {
        project = p;
        price = price_;
    }

    function mint(uint256 who, uint256 value, uint256 randao) external {
        address a = actors[who % 3];
        value = value % 4 == 0 ? value % (2 * price + 1) : price;
        vm.prevrandao(randao);
        vm.deal(a, value);
        vm.prank(a);
        try project.mint{value: value}() returns (uint256 id) {
            firstHash[id] = project.tokenHashes(id);
            paid += value;
        } catch {}
    }

    function transfer(uint256 who, uint256 to, uint256 id) external {
        address a = actors[who % 3];
        vm.prank(a);
        try project.transferFrom(a, actors[to % 3], id % 12) {
            transfers++;
        } catch {}
    }
}

contract InvariantsTest is Test {
    GenArtProject project;
    RoyaltySplitter splitter;
    Handler handler;
    uint256 constant SIZE = 9;
    uint256 constant PRICE = 1_000;

    function setUp() public {
        splitter = new RoyaltySplitter(address(0xCAFE), address(0xBEEF), address(this));
        project = new GenArtProject("N", "S", "slug", address(0xCAFE), address(splitter), 750, SIZE, PRICE, "bundle");
        handler = new Handler(project, PRICE);
        targetContract(address(handler));
    }

    function invariant_supplyOwnershipAndProceeds() public view {
        uint256 minted = project.totalMinted();
        assertLe(minted, SIZE);
        uint256 held;
        for (uint256 i = 0; i < 3; i++) held += project.balanceOf(handler.actors(i));
        assertEq(held, minted, "every token has exactly one holder");
        for (uint256 id = 0; id < SIZE + 1; id++) {
            assertEq(project.ownerOf(id) != address(0), id < minted, "ids are dense");
            assertEq(project.tokenHashes(id), handler.firstHash(id), "hash never changes");
        }
        assertEq(address(splitter).balance, minted * PRICE);
        assertEq(handler.paid(), minted * PRICE);
    }
}
